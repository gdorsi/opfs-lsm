---
"@opfs-lsm/kv": patch
---

`@opfs-lsm/kv/testing` no longer exports `openDbWith`. Open with `openHarnessDb`, which takes the same options and keeps no reserve file unless given `reserveBytes`. To read through the fs without counting the tab's IO, as `openDbWith` did, pass `wrapFs: (fs) => fs`.
