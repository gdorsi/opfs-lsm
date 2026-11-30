# Can `navigator.storage.estimate()` tell kv when storage runs out?

Status: shipped. It cannot. Chrome reports a quota of the usage plus 10 GiB, so a check against the
quota never fires, and Safari's usage lagged a delete by more than 2 s. kv stopped reading the
estimate. It keeps a reserve file and gives it back when the browser refuses a write:
[reserve.md](../reserve.md).

Date: 2026-11-19 for the change, [PR 347](https://github.com/gdorsi/opfs-lsm/pull/347). The Chrome
estimate was measured again on 2026-11-30, in Chrome 158 headless on macOS arm64, an Apple M2 Pro
with 303 GiB free on disk.

## Question

An app has to free database space before the browser refuses a write. kv had a size cap,
`maxBytes: "quota"`, that asked the app for space once `estimate().usage` passed 90% of
`estimate().quota`. Does the estimate say when that moment comes?

## Chrome

A page wrote two OPFS files and read the estimate after each step.

| Step | `usage` | `quota` | `quota − usage` |
|---|---:|---:|---:|
| Empty origin | 0 | 10,737,418,240 | 10 GiB |
| After a 64 MiB file | 67,109,024 | 10,804,527,264 | 10 GiB |
| After 256 MiB more | 335,544,642 | 11,072,962,882 | 10 GiB |
| After both files were removed | 0 | 10,737,418,240 | 10 GiB |

- **The quota is the usage plus 10 GiB.** It moves with every write, so the usage never reaches
  90% of it before the disk does.
- **It is on purpose.** The Chromium announcement
  [Predictable reported storage quota](https://groups.google.com/a/chromium.org/g/blink-dev/c/7q0YGQNVkjs)
  gives the formula for sites without unlimited storage, estimates milestone 133 for it, and names
  two goals: to stop pages from detecting incognito mode, and to reduce fingerprinting.
- **The usage itself was exact and prompt.** It dropped to 0 on the first read after the delete.

## Safari

[opfs-worker-probes.md](opfs-worker-probes.md), probe P3, on Safari 26.6.2: after a 64 MiB file was
removed, `estimate().usage` had not dropped within 2 s, in 2 runs. Chrome and Firefox dropped it
within 2 ms. That may only be a cached value. It still means a page cannot tell from the estimate
that the space it freed is back.

## What kv did instead

The size cap, `db.onPressure` and the estimate read were removed. The refusal itself became the
signal: the write that the browser refuses is the one moment that is exact in every browser.

- **A reserve makes a refusal recoverable.** A delete frees nothing at once, because its bytes
  leave OPFS only after a flush and a compaction, and both write first. With no reserve, the
  recovery of a time-ordered database failed in 3 of 4 runs of the test.
- **Under a real limit it held.** With `Storage.overrideQuotaForOrigin` in Chrome, a write was
  refused, the handler ran once, the run files went from 10.5 MB to 3.3 MB, and the reserve file
  was written again.
- **The fill is cheap.** Writing the 24 MiB file took about 30 ms in Chrome.

## What was not measured

- A full quota in Firefox and Safari.
- A refused WAL append in a real browser. Chrome's quota override lets IndexedDB commits through,
  so only a fake IndexedDB covered it.
