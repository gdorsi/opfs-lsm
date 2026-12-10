---
"@opfs-lsm/kv": patch
---

In Firefox and Safari, a cold read of neighbouring keys is faster: the read worker reads the nearby blocks a tab asks for at once as one span of the file.
