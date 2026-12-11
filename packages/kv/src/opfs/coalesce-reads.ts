/** `length` bytes at `offset`, in a buffer nothing else holds. */
type ReadSpan = (offset: number, length: number) => Promise<ArrayBuffer>;

type Want = {
  readonly offset: number;
  readonly length: number;
  readonly resolve: (bytes: Uint8Array) => void;
  readonly reject: (err: unknown) => void;
};

/**
 * Two wants closer than this share a span, and the bytes between them are
 * read and dropped. In Chrome a read costs about as much as 128 KiB to
 * 256 KiB of extra bytes (docs/research/coalesced-page-reads.md).
 */
const MAX_GAP = 128 * 1024;
/** A span is copied out want by want, so its size is extra memory while it lands. */
const MAX_SPAN = 1024 * 1024;
/**
 * Results share their span's buffer when they cover at least this share of
 * it. One of them still held then keeps the whole span alive, so a holder
 * that counts its bytes can be off by the rest of the span: at most
 * `MAX_SPAN` per span, and under a third more than it counts when every
 * result is held.
 */
const SHARE_NUMERATOR = 3;
const SHARE_DENOMINATOR = 4;
/**
 * Microtask turns with no new want before a batch is read. Callers that
 * woke on the same promise reach their read a turn or two apart.
 */
const QUIET_TURNS = 2;

/**
 * Splits ranges sorted by offset into the spans one read each covers:
 * ranges closer than `MAX_GAP` share a span of at most `MAX_SPAN`.
 */
export function spans<R extends { readonly offset: number; readonly length: number }>(sorted: readonly R[]): { ranges: R[]; from: number; to: number }[] {
  const out: { ranges: R[]; from: number; to: number }[] = [];
  let first = 0;
  let end = sorted[0]!.offset + sorted[0]!.length;
  const close = (i: number) => out.push({ ranges: sorted.slice(first, i), from: sorted[first]!.offset, to: end });
  for (let i = 1; i < sorted.length; i++) {
    const r = sorted[i]!;
    const joined = Math.max(end, r.offset + r.length);
    if (r.offset - end > MAX_GAP || joined - sorted[first]!.offset > MAX_SPAN) {
      close(i);
      first = i;
      end = r.offset + r.length;
    } else end = joined;
  }
  close(sorted.length);
  return out;
}

/**
 * A `read(offset, length)` over one immutable file that serves the reads
 * of a batch with one `readSpan` per run of nearby ranges. A batch is
 * every read issued before the microtask queue goes quiet, so a lone read
 * starts within the same task. A result is its own buffer, or a view of
 * the span when the batch wanted most of it (`SHARE_NUMERATOR`).
 */
export function coalesceReads(readSpan: ReadSpan): (offset: number, length: number) => Promise<Uint8Array> {
  let batch: Want[] = [];

  const issue = (wants: readonly Want[], to: number): void => {
    const from = wants[0]!.offset;
    readSpan(from, to - from)
      .then((span) => {
        let wanted = 0;
        for (const w of wants) wanted += w.length;
        // Wants that fill most of the span share its buffer: a copy each would cost a second pass over bytes that are nearly all kept anyway.
        const share = wanted * SHARE_DENOMINATOR >= span.byteLength * SHARE_NUMERATOR;
        for (const w of wants) {
          const at = w.offset - from;
          w.resolve(share ? new Uint8Array(span, at, w.length) : new Uint8Array(span.slice(at, at + w.length)));
        }
      })
      // A throw above, as from a span shorter than the wants, rejects them too.
      .catch((err: unknown) => {
        for (const w of wants) w.reject(err);
      });
  };

  const drain = async (): Promise<void> => {
    for (let quiet = 0, seen = batch.length; quiet < QUIET_TURNS; ) {
      await null;
      if (batch.length > seen) {
        seen = batch.length;
        quiet = 0;
      } else quiet++;
    }
    const wants = batch.sort((a, b) => a.offset - b.offset);
    batch = [];
    for (const { ranges, to } of spans(wants)) issue(ranges, to);
  };

  return (offset, length) =>
    new Promise<Uint8Array>((resolve, reject) => {
      batch.push({ offset, length, resolve, reject });
      if (batch.length === 1) void drain();
    });
}
