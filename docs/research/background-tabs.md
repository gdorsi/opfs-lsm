# What Firefox and Safari do to a background tab

Status: reference. Desktop Firefox slows a hidden page's timers and does not stop the tab. Safari on macOS suspends the whole web process about 4 minutes after its tab is hidden, and neither browser fires a `freeze` event. Before June 2026 a suspended Safari tab could block IndexedDB for every other tab. In Safari 18.6 a suspended tab kept its Web Locks and its sync access handle.

Date: 2026-12-21. One probe in Safari 18.6 on macOS 15.7.3, one run. The rest is source reading: Firefox at `0eccab23` (164.0a1) and WebKit at `9fa3028b`, both development branches: a shipped version can differ.

## Question

A tab without a SharedWorker host flushes and compacts in a dedicated Worker, under a Web Lock. What happens to that Worker, its lock and its IndexedDB transactions when the user hides the tab?

## Summary

| Hidden tab | Firefox desktop | Firefox Android | Safari |
|---|---|---|---|
| Page timers | At most one a second, plus a CPU budget | Page suspended | At most one a second |
| Dedicated Worker timers | Not throttled in release | Not stopped by the page's suspension | No Worker rule found |
| Whole process stopped | No rule found | Left to Android, not studied | Yes |
| What keeps it running | Not needed | An awake request, such as media or a call | Audio, capture, notifications, title changes |
| `freeze` and `resume` events | No | No | No |
| Enters bfcache with a Worker's lock held | No | No | Yes, and keeps the lock |

[MDN's compatibility data](https://github.com/mdn/browser-compat-data/blob/main/api/Document.json) lists `freeze`, `resume` and `wasDiscarded` in Chrome 68 only. Mozilla's [position on Page Lifecycle](https://github.com/mozilla/standards-positions/issues/87) is still open.

## Firefox

- **A page's timers get a clamp and a budget.** The [1,000 ms clamp](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/modules/libpref/init/StaticPrefList.yaml#L4195) always applies to a hidden page. The [50 ms budget](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/modules/libpref/init/StaticPrefList.yaml#L5868) refills 1 ms every 100 ms ([regeneration rate](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/modules/libpref/init/StaticPrefList.yaml#L5855)), and an overdrawn budget delays timers further ([minimum delay](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/dom/base/TimeoutManager.cpp#L208)).
- **An open IndexedDB database lifts the budget, not the clamp.** So do WebRTC and WebSockets ([budget exemptions](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/dom/base/TimeoutManager.cpp#L1319)). Audio lifts both.
- **Worker throttling is built and off in release.** [`dom.workers.throttling.enabled`](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/modules/libpref/init/StaticPrefList.yaml#L5584) is true on Nightly only. [Bug 1818463](https://bugzilla.mozilla.org/show_bug.cgi?id=1818463) tracked it.
- **Android suspends inactive pages.** [`dom.suspend_inactive.enabled`](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/modules/libpref/init/StaticPrefList.yaml#L6670) is true there only. A page stays awake while it has an awake request ([`InactiveForSuspend`](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/docshell/base/BrowsingContext.cpp#L3566)), and a group is suspended once all its tabs are inactive ([`ShouldSuspendAllTopLevelContexts`](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/docshell/base/BrowsingContextGroup.cpp#L365)). A Worker's own thread is not paused: [`ParentWindowPaused`](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/dom/workers/WorkerPrivate.cpp#L2313) pauses only what it sends to the page.
- **A held lock keeps a page out of bfcache,** a dedicated Worker's lock included ([`NotifyBFCacheOnMainThread`](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/dom/locks/LockManagerChild.cpp#L25), [the bfcache check](https://github.com/mozilla-firefox/firefox/blob/0eccab2387eb72369ff2991886bcde249864aa12/dom/base/Document.cpp#L12787)).
- **Sleeping tabs are a request, not a feature:** [bug 1545701](https://bugzilla.mozilla.org/show_bug.cgi?id=1545701), unconfirmed.

## Safari

### The process is suspended

- **After 4 minutes on macOS.** Hiding a tab starts a timer ([`dropVisibleActivity`](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebKit/UIProcess/WebPageProxy.cpp#L769), [delay](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebKit/UIProcess/WebProcessPool.cpp#L3400), [macOS only](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WTF/wtf/PlatformEnableCocoa.h#L1253)). It was 8 minutes until February 2026 ([bug 307039](https://bugs.webkit.org/show_bug.cgi?id=307039)). After recent critical memory pressure it is 10 s, in an app that opts in ([fast delay](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebKit/UIProcess/WebProcessPool.cpp#L3409)). Whether Safari does was not checked.
- **Then nothing in the process runs,** Workers included. An app built with a recent SDK drops the last assertion that kept the process schedulable ([default assertion](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebKit/Shared/WebPreferencesDefaultValues.cpp#L220), [bug 246304](https://bugs.webkit.org/show_bug.cgi?id=246304)).
- **A busy tab can go sooner.** A hidden process over its CPU limit is suspended on macOS, or terminated ([`didExceedCPULimit`](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebKit/UIProcess/WebProcessProxy.cpp#L2983)). Compaction is such work.
- **Page timers align to 1 s** before that ([1 s alignment](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebCore/page/DOMTimer.h#L54)).
- **What keeps a process running:** [audio and capture](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebKit/UIProcess/WebPageProxy.cpp#L4417), [notifications](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebKit/UIProcess/WebPageProxy.cpp#L20059) shown or allowed, and a [title](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebKit/UIProcess/WebPageProxy.cpp#L12865) changed without user action. The title rule does not apply on small screens. Holding a Web Lock is not on the list.

### What a suspended tab holds

- **IndexedDB: fixed in June 2026.** Its open transactions neither committed nor aborted, and every other process queued behind them "until the suspended process is killed, which can take over 30 minutes" ([WebKit PR 67039](https://github.com/WebKit/WebKit/pull/67039), [bug 315804](https://bugs.webkit.org/show_bug.cgi?id=315804)). WebKit now aborts the ones that block another process. The release that first shipped it was not looked up.
- **Web Locks and sync access handles: held.** The probe below shows it in Safari 18.6. In the current source the [lock registry proxy](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebKit/UIProcess/WebLockRegistryProxy.cpp#L65) has no step for a suspended process, so newer versions probably do the same. That is inferred.

### Probe: a hidden tab that holds a lock and a handle

`node docs/research/background-tabs/run.mjs` opens a tab whose Worker holds a Web Lock and a sync access handle, and whose page holds a second lock. Another tab covers it. The Worker posts a heartbeat every 2 s. Once it stops, a new tab asks for both locks and the handle every 5 s.

| Time since hidden | What happened in Safari 18.6 |
|---:|---|
| 0 s | `visibilitychange` to `hidden`, the last event the tab reported |
| 481 s | The last heartbeat |
| 556 to 752 s | `locks.query()` listed both locks as held, neither request was granted, and `createSyncAccessHandle()` failed with `InvalidStateError`, in every try |

- **481 s matches the 8 minute delay** WebKit had before February 2026.
- **Suspension is inferred from the silence** and that match. The process state was not read.
- **When the lock comes back was not seen.** The run ended with the tab still hidden.

### bfcache

- **The page's own locks are released** since July 2025 ([WebKit PR 47797](https://github.com/WebKit/WebKit/pull/47797), [`WebLockManager::suspend`](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebCore/Modules/web-locks/WebLockManager.cpp#L414)).
- **A Worker's locks are not.** [`Worker::suspend`](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebCore/workers/Worker.cpp#L188) blocks the Worker's thread on [a semaphore](https://github.com/WebKit/WebKit/blob/9fa3028ba9b06e9db6b5b60c171f4a2c5e4b9a33/Source/WebCore/workers/WorkerOrWorkletThread.cpp#L342), and releases no lock. This agrees with probe P7 of [opfs-worker-probes.md](opfs-worker-probes.md), where Safari 26.6.2 kept a cached page's Worker lock and handle.

## What it means for kv

- **Ending the Worker host on `pagehide` is still needed in Safari,** for bfcache.
- **`pagehide` does not cover suspension.** A hidden tab gets `visibilitychange` when it is hidden, and nothing 4 minutes later. A Worker host suspended while it holds the ingest or compaction lock would delay every other tab's flush. The probe shows the lock staying held. kv itself was not run.

## What was not measured

- Safari 26, and whether the locks are released when the suspended tab is shown or closed.
- Firefox, in a real browser.
- A SharedWorker whose tabs are all hidden, in Safari.
- iOS timing, and Android's own limits on Firefox.

## Sources

Every source link above is pinned to the commit that was read. Chrome's rules, for comparison: [Page Lifecycle API](https://developer.chrome.com/docs/web-platform/page-lifecycle-api), [freezing on Energy Saver](https://developer.chrome.com/blog/freezing-on-energy-saver), which spares a tab whose Web Lock or IndexedDB connection blocks others, and [timer throttling in Chrome 88](https://developer.chrome.com/blog/timer-throttling-in-chrome-88).
