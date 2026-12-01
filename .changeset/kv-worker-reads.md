---
"@opfs-lsm/kv": patch
---

kv: a tab reads run files through a dedicated worker that holds read-only sync access handles, where the browser has them (Chromium). Elsewhere reads go through the async API as before.
