# A frozen dedicated Worker host

Two tabs with no `SharedWorker` in the page write one database, each through its own dedicated Worker host. DevTools freezes the second tab twice. While its host is idle, the first tab flushes without it. While its host holds the ingest lock, the first tab's puts go on and its flush waits. Once the tab resumes, both flushes end. Then the second tab enters the back/forward cache mid-flush: its host stops, and a new one starts when it comes back, finishes the flush it was asked for, and flushes again. The first tab reads every row of both tabs.

## Sub-features

- `freeze-idle-host`: the other tab frozen with its host idle does not hold this tab's flush.
- `freeze-held-lock`: a fact, logged. The other tab frozen while its host holds `opfs-lsm-ingest/<name>` keeps that lock held 1 s later, so Chrome froze the dedicated Worker with its page.
- `freeze-puts-go-on`: this tab's puts resolve while the other host is frozen.
- `freeze-flush-waits`: a fact, logged. This tab's flush waits 5 s for the frozen host.
- `freeze-resume`: this tab's flush ends within 20 s of the resume, and the other tab's flush ends with a generation.
- `bfcache-host-stops`: with the other tab in the back/forward cache mid-flush, this tab takes the ingest lock at once.
- `bfcache-host-restarts`: the other tab comes back from the cache, not reloaded, and its new host ends the flush asked before the cache and flushes a new write.
- `freeze-no-loss`: no row of either tab is lost.

## How to get to it (user POV)

- Run the two-tab script with `TWO_TAB_HOSTS=dedicated TWO_TAB_FREEZE=1` (`two-tab.html?scenario=freeze&hosts=dedicated` as tab A). Tab A asks the script, over `/cdp`, to open a holder tab (`two-tab.html?role=holder`), and to freeze, resume and read it through DevTools.

## Driving it with verify-opfs-lsm

- **Run.** `.agents/skills/verify-opfs-lsm/bin/verify-opfs-lsm drive freeze`, after `doctor: ok`. Exit code `0`.
- **Confirm.** Stdout contains `tabs=2`, `mode=dedicated Worker`, `idle host frozen: this tab flushed`, `host frozen holding the ingest lock: the lock stays held 1 s later`, `this tab's puts go on while the other host is frozen`, `this tab's flush waits for the frozen host`, `tab f resumed: this tab's flush ended`, `tab f in the back/forward cache mid-flush: this tab took the ingest lock at once`, `tab f back: its host started again`, `no row lost` and `freeze ok`.
- **Proof.** Keep `artifacts/freeze/<run-id>/stdout.txt`.

## Gotchas

- The ingest lock is taken per run of a flush, so a freeze can land between two runs. The scenario then resumes the tab and tries a flush twice as big, up to four times, and logs each miss.
- `TWO_TAB_STAGED=1` runs the same scenario with staged files.
- The freeze is forced with `Page.setWebLifecycleState`. Chrome's own freezing (Energy Saver, Android's background tabs) decides by other rules, and this drive does not show them.
- The holder page fills its database before it signals ready, so the first freeze finds its host idle.
- Chrome evicts a cached page once another tab asks for a lock it holds, or lists the locks with `navigator.locks.query()`. The page holds shared locks on the run files it reads, so the scenario calls nothing that touches them while the tab is away. It checks the ingest lock with an `ifAvailable` request, which the page never holds.
- The server sends `cache-control: no-cache` in this scenario, as in `destroy`, so the page can enter the back/forward cache.
