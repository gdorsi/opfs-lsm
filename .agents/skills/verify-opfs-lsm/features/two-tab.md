# Two-tab SharedWorker visibility

Two-tab visibility lets one tab put and ingest while another tab keeps a pinned view, then both tabs agree on the key after ingest through the SharedWorker and OPFS SST path. A last step opens a second database name next to the first and checks that the two stay apart.

## Sub-features

- `two-tab-warm` seeds and ingests so SST readers are warm before the peer write.
- `two-tab-peer-put` puts `k=v` from the peer tab into the shared IndexedDB WAL.
- `two-tab-pin` holds a view across peer ingest and still reads `k=v`.
- `two-tab-fresh` reads `k=v` on a fresh get after ingest.
- `two-tab-range` finds `k` in a range scan after ingest.
- `two-tab-reverse` puts from the leader and gets from the peer after ingest.
- `two-tab-second-db` opens a second database name next to the first in both tabs, writes the same keys with different values in each, flushes both, and reads each name from the other tab: only its own values.
- `two-tab-storage` finds an IndexedDB database `opfs-lsm-wal/<name>` and a non-empty OPFS folder `opfs-lsm/<name>/` for each name.
- `two-tab-empty-second` deletes every key of the second name with `deleteRange({})`; it reads empty in both tabs and the first name still reads every row in both tabs, and takes a write.
- `two-tab-remove-second` runs `destroyDb` on the second name while both tabs hold a handle on each name. The second name's handle closes in both tabs, with reason `destroyed` in tab A; no handle on the first name closes. `opfs-lsm-wal/<name>-second` and `opfs-lsm/<name>-second/` are gone, the first name's database and folder stay, and the first name reads and takes writes in both tabs.

## How to get to it (user POV)

- Run the package two-tab script (headless Chrome opens tab A and tab B on `two-tab.html`).
- Or open `packages/kv/proof/two-tab.html?auto=1&role=a` and a second page with `role=b` against a built `dist` served over HTTP (the script does this).

## Driving it with verify-opfs-lsm

Preconditions:

- `verify-opfs-lsm doctor` prints `doctor: ok`.
- No need to clear OPFS manually; the harness uses a disposable Chrome profile.

- **Run SharedWorker two-tab.** Execute `.agents/skills/verify-opfs-lsm/bin/verify-opfs-lsm drive two-tab`. Exit code `0`.
- **Confirm two pages.** Stdout contains `tabs=2`.
- **Confirm SharedWorker mode.** Stdout contains `mode=SharedWorker` and does not claim local EngineHost as the only mode.
- **Confirm scenario.** Stdout contains `warm seed generation=`, `pinned generation=`, `fresh k=v`, `range has k`, `other tab saw after=yes`, `large value ok`, `tab B reads only its own values in two-tab and two-tab-second`, `tab A reads only its own values in two-tab and two-tab-second`, `two-tab-second emptied, two-tab reads its`, `destroyDb(two-tab-second) closed its handle in both tabs`, `opfs-lsm-wal/two-tab-second and opfs-lsm/two-tab-second/ gone`, `two-tab reads and writes in both tabs after destroyDb(two-tab-second)`, `two-databases ok`, `shipped-worker ok`, `read worker ok`, and `two-tab ok`. The harness opens the worker that keeps a meter, so the `shipped-worker ok` step opens one database through `openDb`: the SharedWorker an app loads flushes it, and `readStats` rejects there. The `read worker ok` step opens one more through `openDb` and removes a run file it reads: Chrome must refuse while the read worker holds the file with a read-only sync access handle, and allow it after `close()`.
- **Proof.** Keep `artifacts/two-tab/<run-id>/stdout.txt` and `exit_code.txt`. The log must include `large value ok`, `two-databases ok`, `two-tab ok` and `tabs=2`.

## Gotchas

- Missing `dist` fails before Chrome opens — run `launch` first.
- Headless background throttling breaks tab B ingest; the harness already passes `--disable-background-timer-throttling` and related flags. Do not strip them.
- `TWO_TAB_LOCAL=1` is a different feature (`two-tab-local`). It must not be reported as SharedWorker proof.
- Success is the `two-databases ok` and `two-tab ok` lines, not merely Chrome exiting. The driver exits `1` when `large value ok` or `two-databases ok` is missing from a default run (`quota` and `destroy` do not run those steps).
- The second name is `<name>-second`. The run removes it with `destroyDb`, so it leaves no `opfs-lsm/two-tab-second/` behind.
