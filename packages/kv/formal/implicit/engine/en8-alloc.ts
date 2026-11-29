/**
 * EN8. The allocator's free list: tryAlloc, tryRealloc and free walk it and
 * trust it. tests/alloc-model.test.ts checks blocks and tiling on random
 * runs; nothing checks the list itself. After every operation:
 *
 *   - the heap from its start to `end` (4 bytes before the end of memory)
 *     is tiled by blocks of 16+ bytes in multiples of 8;
 *   - the list from its head visits, in strictly increasing address order
 *     and ending at 0, exactly the blocks whose header has the free bit;
 *   - no two free blocks touch;
 *   - live payloads are 8-byte aligned, as long as asked, inside the heap,
 *     apart, and keep their bytes, also across a refused realloc.
 *
 * Exhaustive bounded: every sequence of 5 operations, each an alloc of
 * {1, 13, 100, 20 000, 40 000} bytes, a free of any live block, or a
 * realloc of any live block to one of those sizes, under a 2-page memory
 * cap (the heap starts past a 32 KiB stack, so three 40 000-byte blocks do
 * not fit and grows fail). Then the 4 GiB edge: memory grown to 65 536 pages,
 * where `memory.size() << 16` wraps to 0, still gives `end` = 2^32 - 4 and
 * a tiled heap. z3 proves the arithmetic (en8-alloc.py).
 *
 *   npx tsx formal/implicit/engine/en8-alloc.ts
 */
import { allocHarness, allocModule, fail, proveWithZ3, type AllocHarness } from "./harness.ts";

proveWithZ3("en8-alloc.py");

const SIZES = [1, 13, 100, 20_000, 40_000];
const DEPTH = 5;
type Op = { kind: "alloc"; size: number } | { kind: "free"; i: number } | { kind: "realloc"; i: number; size: number };
type Live = { ptr: number; size: number; tag: number };

function invariants(a: AllocHarness, live: Live[], trail: Op[]): void {
  const view = new DataView(a.memory.buffer);
  const bytes = new Uint8Array(a.memory.buffer);
  const end = a.memory.buffer.byteLength - 4;
  const why = (message: string, extra?: object) => fail(`en8 ${message}`, { trail, live, ...extra });
  // Before the first allocation the heap is not set up: `end` is 0 and the list empty.
  if (a.end() === 0 && a.list() === 0 && !live.length) return;
  if (a.end() >>> 0 !== end) why("end is not 4 bytes before the end of memory", { end: a.end() >>> 0, want: end });
  const free: number[] = [];
  const starts = new Set<number>();
  let at = a.heapStart() >>> 0;
  let prevFree = false;
  while (at < end) {
    const header = view.getUint32(at, true);
    const size = header & ~1;
    if (size < 16 || size % 8 || at + size > end) why("a block breaks the tiling", { at, size });
    const isFree = (header & 1) === 1;
    if (isFree && prevFree) why("two free blocks touch", { at });
    if (isFree) free.push(at);
    starts.add(at);
    prevFree = isFree;
    at += size;
  }
  if (at !== end) why("the blocks do not end at the heap's end", { at, end });
  const listed: number[] = [];
  for (let b = a.list() >>> 0; b; b = view.getUint32(b + 4, true)) {
    if (listed.length > free.length || (listed.length && b <= listed.at(-1)!)) why("the free list is out of address order or loops", { listed, b });
    if (!starts.has(b)) why("the free list holds an address that is not a block", { b });
    listed.push(b);
  }
  if (listed.join() !== free.join()) why("the free list is not the set of free blocks", { listed, free });
  const sorted = [...live].sort((x, y) => x.ptr - y.ptr);
  sorted.forEach((l, k) => {
    if (l.ptr % 8) why("a payload is not 8-byte aligned", { l });
    if (!starts.has(l.ptr - 4) || view.getUint32(l.ptr - 4, true) & 1) why("a live payload is not an allocated block", { l });
    if ((view.getUint32(l.ptr - 4, true) & ~1) < l.size + 4) why("a block is shorter than its payload", { l });
    const next = sorted[k + 1];
    if (next && l.ptr + l.size > next.ptr - 4) why("two live blocks overlap", { l, next });
    for (let i = 0; i < l.size; i++) if (bytes[l.ptr + i] !== l.tag) why("a live block's bytes changed", { l, i });
  });
}

/** Every op that can follow, given how many blocks are live. */
function nextOps(live: number): Op[] {
  const ops: Op[] = SIZES.map((size) => ({ kind: "alloc", size }));
  for (let i = 0; i < live; i++) {
    ops.push({ kind: "free", i });
    for (const size of SIZES) ops.push({ kind: "realloc", i, size });
  }
  return ops;
}

const module = await allocModule(2);
let sequences = 0;
let refused = 0;
let tags = 0;

/** Run `trail` on a fresh allocator; check the invariants after the last op (each prefix was checked as its own trail). */
function run(trail: Op[]): Live[] {
  const a = new WebAssembly.Instance(module, {}).exports as unknown as AllocHarness;
  const live: Live[] = [];
  const bytes = () => new Uint8Array(a.memory.buffer);
  for (const op of trail) {
    if (op.kind === "alloc") {
      const ptr = a.alloc(op.size) >>> 0;
      if (!ptr) {
        refused++;
        continue;
      }
      const tag = 1 + (tags++ % 250);
      bytes().fill(tag, ptr, ptr + op.size);
      live.push({ ptr, size: op.size, tag });
    } else if (op.kind === "free") {
      a.release(live[op.i]!.ptr);
      live.splice(op.i, 1);
    } else {
      const l = live[op.i]!;
      const moved = a.realloc(l.ptr, op.size) >>> 0;
      if (!moved) {
        refused++;
        continue;
      }
      const kept = Math.min(l.size, op.size);
      const b = bytes();
      for (let i = 0; i < kept; i++) if (b[moved + i] !== l.tag) fail("en8 a realloc lost bytes", { trail, l, moved, i });
      b.fill(l.tag, moved, moved + op.size);
      live[op.i] = { ptr: moved, size: op.size, tag: l.tag };
    }
  }
  invariants(a, live, trail);
  sequences++;
  return live;
}

function explore(trail: Op[]): void {
  const live = run(trail);
  if (trail.length === DEPTH) return;
  for (const op of nextOps(live.length)) explore([...trail, op]);
}
explore([]);

// The 4 GiB edge.
const big = await allocHarness(65536);
const MAX_PAYLOAD = 0x7fff0000;
const huge = [big.alloc(MAX_PAYLOAD) >>> 0, big.alloc(MAX_PAYLOAD) >>> 0, big.alloc(40_000) >>> 0, big.alloc(40_000) >>> 0];
if (huge.includes(0) || big.memory.buffer.byteLength !== 2 ** 32) fail("en8 memory did not reach 65 536 pages", { huge, bytes: big.memory.buffer.byteLength });
if (big.end() >>> 0 !== 2 ** 32 - 4) fail("en8 end at 65 536 pages is not 2^32 - 4", { end: big.end() >>> 0 });
if (big.alloc(100_000) !== 0) fail("en8 an allocation past 4 GiB was not refused");
const view = new DataView(big.memory.buffer);
let at = big.heapStart() >>> 0;
while (at < 2 ** 32 - 4) {
  const size = view.getUint32(at, true) & ~1;
  if (size < 16) fail("en8 the heap at 4 GiB breaks the tiling", { at, size });
  at += size;
}
if (at !== 2 ** 32 - 4) fail("en8 the heap at 4 GiB does not end at 2^32 - 4", { at });
big.release(huge[3]!);
big.release(huge[2]!);
if (big.alloc(70_000) >>> 0 !== huge[2]) fail("en8 freed space at the top of 4 GiB was not reused");
console.log(`en8 ok: ${sequences} operation sequences up to ${DEPTH} long (${refused} refusals) keep the heap tiled and the free list exact; 4 GiB ends at 2^32 - 4`);
