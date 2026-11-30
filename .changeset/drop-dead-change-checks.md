---
"@opfs-lsm/kv": patch
"@opfs-lsm/docstore": patch
"@opfs-lsm/tanstack-db": patch
---

Smaller bundles and one less branch per change event, from checks that could not fire. kv after open is 39 brotli bytes smaller and docstore 41. No behavior changes. The run-file writer no longer checks for a write after `finish` or `abort`, or a second `finish`, which no caller makes. tanstack-db's eager sync no longer tests a phase that its change listener never sees.
