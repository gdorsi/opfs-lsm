# One meta read and one `m/` listing per open

Status: rejected. No code changed. An open still lists `m/` twice, once for its read-ahead and once
for its recovery check, and reads the WAL meta record in a transaction of its own beside the tail's.

Date: 2026-12-10. Chrome 158 headless, macOS arm64, Apple M2 Pro, base commit `012db9fb`. Seven
other sessions shared the machine through one bench lock: the load average was 1.3 to 3.9.

## Question

Issue 609, item 8: does an open get faster when its recovery check takes the read-ahead's listing of
`m/`, and the meta record from the transaction that reads the tail, instead of a second listing and
a second IndexedDB transaction?

## Verdict

No gain separated on a desktop. Both builds opened a settled 100,000-entry database, 40 rounds
in fresh tabs, order rotated each round:

| build | open, median | quartiles |
|---|---|---|
| base | 13.85 ms | 13.19 to 15.13 |
| one listing, meta in the tail read | 13.61 ms | 12.27 to 14.90 |
| per-round difference | −0.30 ms | −1.66 to +1.13 |

One traced open of the changed build took 15.53 ms. In it, `indexedDB.open` ran from 2.55 to
13.46 ms, 10.90 ms. The `m/` handle was found at 4.26 ms, about 9 ms before IndexedDB answered.
The meta gets of the tail's transaction started at 13.86 to 13.91 ms, took 0.67 ms each, and ended
about 1.1 ms after IndexedDB answered. In the base, the meta record's own transaction ran beside
those gets. Neither saved call was on the path the open waited on.

Not measured: a phone, where research on [phone-cold-open.md](phone-cold-open.md) found that
IndexedDB and OPFS slow each other by a fifth. The change also made a slow first listing hold the
open, where the recovery check's own listing could have answered first.

Reproduce: `node bench/probes/open-paired.ts --a <base packages/kv> --b <changed packages/kv> --rounds 40`.
