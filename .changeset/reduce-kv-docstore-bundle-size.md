---
"@opfs-lsm/kv": patch
"@opfs-lsm/docstore": patch
---

Reduce bundle sizes of `@opfs-lsm/kv` (main thread, SharedWorker, ReadWorker, and wasm engine) and `@opfs-lsm/docstore` by optimizing cold wasm paths and key/varint helpers, converting internal classes and records to `#private` fields, closures, and compact tuples, and deduplicating hot and cold code paths.
