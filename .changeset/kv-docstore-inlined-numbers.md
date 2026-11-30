---
"@opfs-lsm/kv": patch
"@opfs-lsm/docstore": patch
---

Smaller bundles: kv's main-thread JavaScript is 20.3 kB gzip, from 20.5 kB, and docstore's own chunk 17.1 kB, from 17.2 kB. The numbers each module names are written into `dist` as literals, since a Vite build does not inline a top-level `const`. Nothing a caller sees changed.
