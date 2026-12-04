# Rust, Zig or AssemblyScript for the wasm engine

Status: shipped. The engine was ported from Rust to Zig and to AssemblyScript, with the same ABI and
the same bytes out. AssemblyScript came out at half the gzip size of the other two, with less
memory and the same speed within the noise, and it replaced Rust. The engine is in
`packages/kv/engine/`, and [its ABI](../../packages/kv/engine/abi.md) did not change.

Date: 2026-11-23. The numbers come from the two ports,
[PR 397](https://github.com/gdorsi/opfs-lsm/pull/397) (Zig, closed unmerged) and
[PR 400](https://github.com/gdorsi/opfs-lsm/pull/400) (AssemblyScript, merged). Each was measured
against the Rust build of its day, on a machine shared with other jobs.

## Question

The engine encodes run files on flush, merges them in compaction, checks CRCs and filters a scan
inside a block. It was 13.3 kB gzipped in Rust. Would another language make it smaller without
making it slower?

## The three builds

- **Rust 1.93.1**, `no_std`, with [talc](https://crates.io/crates/talc) 5.1 as the allocator.
  `opt-level = "z"`, fat LTO, one codegen unit, `panic = "abort"`, stripped, then `wasm-opt -Oz`.
  The hot crate stayed at `opt-level = 3`, because at `"z"` the merge ran at half speed.
- **Zig 0.17.1**, `wasm32-freestanding`, `ReleaseFast`, then `wasm-opt -O3`, with its own
  allocator.
- **AssemblyScript 0.28.20**, with a first-fit allocator in place of the runtime. Nothing is
  garbage collected. Buffers and objects live in linear memory, and their owners free them.

Both ports gave the same status and bytes as Rust on encode, scan and merge, on valid and on
corrupt input.

## Size and memory

| | Rust | Zig | AssemblyScript |
|---|---:|---:|---:|
| Gzip bytes | 13,258 to 13,265 | 12,794 | 6,544 |
| Raw bytes | 28,873 | | 16,297 |

Peak memory was measured by a different probe in each port, so each row compares one port with
Rust only.

| Probe | Rust | Port |
|---|---:|---:|
| Zig: three 4 MiB flushes | 30.81 MiB | 11.56 MiB |
| Zig: a merge of 49 sources, 128 KiB windows | 7.81 MiB | 7.75 MiB |
| AssemblyScript: flush | 9.44 MiB | 4.81 MiB |
| AssemblyScript: merge | 7.81 MiB | 6.75 MiB |
| AssemblyScript: merge with flushes | 15.94 MiB | 11.63 MiB |

## Speed

- **Zig: flush 15% faster, the rest within the noise.** Medians of 18 alternating runs: flush 394
  → 437 MB/s, merge 346 → 344 MB/s, scan 832 → 783 MB/s. Flush was faster in 16 of 18 pairs. Merge
  and scan differed by less than the run-to-run spread.
- **AssemblyScript: about the same.** One interleaved local run gave encode 0.91×, scan 0.99× and
  merge 1.06× of Rust's time.
- **The module is a small part of a scan.** Its share of a scan profile was about a fifth. The
  rest was the TypeScript reader.

## Where the gains came from

- **Not from the language.** The AssemblyScript flush and merge gains came from a word-wise key
  compare, 4-byte entry offsets in place of 32-byte entry structs, and blocks written straight
  into the output. A Rust engine could do the same.
- **Fewer checks.** Zig's `ReleaseFast` drops bounds and overflow checks, and the AssemblyScript
  port reads and writes memory with `load` and `store`. Rust kept its bounds checks. In Zig,
  `ReleaseSafe` cost about 12% of merge speed and 2.1 kB gzipped.
- **Small is slow in Zig.** `ReleaseSmall` saved 2.4 kB gzipped, and flushes and merges ran about
  30% slower.
- **Defaults had to go.** Zig's wasm allocator rounds a block up to a power of two and never
  merges freed blocks, so a 128 KiB window took 256 KiB. `std.mem.swap`, `std.mem.order` and
  `ArrayList` growth were each replaced by a few lines. AssemblyScript's TLSF allocator doubles
  memory when it grows, and the port's allocator grows by what an allocation lacks.

## What the choice cost

- **A wrong write no longer traps.** With no bounds checks, a bug in the port writes wrong bytes.
  A checked twin of the engine runs every memory access through a shadow, a fuzzer diffs the twin
  against the shipped build, and a gate holds each engine change to the build before it on output,
  memory, work and size. The header of `packages/kv/scripts/engine-gate.ts` lists them. They cannot see an
  overflow that stays inside one block.
- **cargo fuzz went away**, with the Rust tests.
- **Two tools cannot read the source.** oxlint and fallow do not parse AssemblyScript, so the
  engine has its own lint.

## Why AssemblyScript and not Zig

- Half the size, for the same speed.
- The compiler is an npm dependency with an exact version. The build needs only pnpm, where Zig
  needed a pinned Zig and binaryen.

## What was not measured

- A Rust engine with the same implementation choices as the AssemblyScript one.
- C.
