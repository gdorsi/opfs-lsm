---
"@opfs-lsm/kv": patch
---

`openHarnessDb` and `openDbWith` from `@opfs-lsm/kv/testing` no longer take `writerId`. A handle never received its own BroadcastChannel messages, so the id told nothing apart. Drop the option from test opens.
