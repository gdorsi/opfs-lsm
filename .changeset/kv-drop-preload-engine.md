---
"@opfs-lsm/kv": minor
---

Remove `preloadEngine()`. Since `openDb` stopped loading the wasm engine on the main thread, it only loaded a copy the page never used: the host worker loads its own at boot. Drop the call.
