/**
 * Two reads closer than this share a span, and the bytes between them are
 * read and dropped. In Chrome a read costs about as much as 128 KiB to
 * 256 KiB of extra bytes (docs/research/coalesced-page-reads.md).
 */
const MAX_GAP = 128 * 1024;
/** A span is copied out read by read, so its size is extra memory while it lands. */
const MAX_SPAN = 1024 * 1024;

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
