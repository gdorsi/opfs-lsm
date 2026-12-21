---
description: Notes from building opfs-lsm, a key-value store for the browser.
aside: false
---

# Blog

Notes from building opfs-lsm.

## [The pain and anguish of using OPFS](pain-and-anguish-of-using-opfs.md)

30 November 2026 · Guido D'Orsi

What happened when I tried to build a key-value store on OPFS: async reads slower than IndexedDB, sync handles that don't work in a SharedWorker, locks that outlive their page, and OPFS files that aren't crash-safe on Chrome.
