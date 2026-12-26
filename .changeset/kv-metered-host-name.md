---
"@opfs-lsm/kv": patch
---

`@opfs-lsm/kv/testing` exports `MeteredHost` under its own name, no longer as `EngineHost`. Replace `new EngineHost(…)` with `new MeteredHost(…)`. It behaves as before: a host that counts for `readStats` and keeps no reserve unless given `reserveBytes`.
