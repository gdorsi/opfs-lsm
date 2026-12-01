---
"@opfs-lsm/kv": minor
---

kv: tabs read run files through one dedicated worker per page, started by the first `openDb` and ended when the last handle closes. Where the browser opens a sync access handle with `mode: "read-only"` (Chromium), a cold read takes about 20 µs in place of about 160 µs. Elsewhere the worker reads with `getFile()`, as tabs did before. The change adds about 0.2 kB gzip at import, and the worker about 1 kB brotli after open.
