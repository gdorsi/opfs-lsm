---
description: Notes from building opfs-lsm, a key-value store for the browser.
aside: false
---

# Blog

Notes from building opfs-lsm.

## [The things I didn't know about browsers before working on OPFS-LSM](things-i-didnt-know-about-browsers.md)

30 November 2026 · Guido D'Orsi

What surprised me while building a key-value store on OPFS and IndexedDB: an async file API that is 30 times slower than the sync one, a storage quota that tells nothing, locks that outlive their page, and how little WASM a database needs.
