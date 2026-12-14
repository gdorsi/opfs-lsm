---
"@opfs-lsm/kv": minor
---

Remove `preloadEngine()`. Since `openDb` stopped loading the wasm engine on the main thread, `preloadEngine()` only compiled a copy the page never ran: the host worker loads its own at boot. Drop the call.
