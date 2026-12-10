# Shadow checks of a valueContains scan

Status: rejected. No code changed. A `valueContains` scan checks each match against the newer
levels, as [design.md, "Reads"](../design.md#reads) describes.

Date: 2026-12-10. Chrome 158 headless and Node 26.13.1, macOS arm64, Apple M2 Pro, base commit
`012db9fb`. Other sessions used the machine. The Chrome run held a machine-wide lock and
started at load 3.8.

## Question

Issue #609, item 6, read the check that keeps a match only when no newer level holds its key.
That check returned the first level's Miss, so a cold check of several newer levels would load
one block per round. Would walking past the Miss, as a cold get does, start those loads
together and make a cold `search` faster?

## What was measured

The check missed only if a newer level's block for the match's key was not resident. The merge
under the scan peeked every source before it yielded an entry, and a newer source's cursor then
waited on a key past the match or had ended. Either way that cursor had loaded the block that
held the match's key, so the check found it in the cache.

| Probe | Shadow checks | Misses |
|---|---|---|
| Node: 200 random cold scans, 2 to 5 levels of 400 keys, random bounds, forward and backward | 8,535 | 0 |
| Chrome: `tracker/goals --size small`, docstore, one run, with a check that throws on a Miss; L0×3 L1×10 when the goals ran | not counted | 0 |

The Chrome run passed every phase, 5 cold, 4 first and 15 warm `search` calls included, so no
check missed, though each match from L1 was checked against three L0 runs. A walk past the Miss
has nothing to overlap, so no paired benchmark ran. Reproduce the Node probe by wrapping each
`RunLevel.get` to count Misses around `matchingStep` in a cold `PageCache`.

## Not measured

Three cases could still miss: a newer run that range deletes covered within the scan's bounds,
which the scan passed over unread, a block the cache evicted between the cursor's load and the
check, and a block larger than `cacheBytes`, which the cache never admits (an inline value near
1 MiB with `cacheBytes` near its 1 MiB floor). None occurred in the tracker goals.
