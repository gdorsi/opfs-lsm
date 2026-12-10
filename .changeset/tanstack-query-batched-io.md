---
"@opfs-lsm/tanstack-query": patch
---

The results that wait for the tab to be idle are stored in one transaction instead of one each: 20 results (826 KB) are stored in 5.9 ms instead of 13.5 in Chrome.
