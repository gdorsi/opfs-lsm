---
"@opfs-lsm/kv": patch
---

`openDb` no longer loads the wasm engine on the main thread (only the host worker loads it), and `range({ valueContains })` scans SST blocks in place in TypeScript. Smaller bundle at import and after open.
