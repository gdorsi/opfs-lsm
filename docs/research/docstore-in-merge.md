# A list in eq: parallel range reads and a sync merge

Status: rejected. Reading each range of a list in `eq` with one `rangeValues` call, all at once,
and merging them in one sync pass did not make `triagePage`, `labelPage` or `myIssues` faster in
Chrome. Decoding the leading `eq` values once per page did not separate in Node either.

Date: 2026-12-10. Chrome 158 headless and Node 26.13.1, macOS arm64, Apple M2 Pro, base commit
`012db9fb`. Seven other agents benched on the same machine, each run under one lock. The load
average was 1.2 to 3.8 at each run's start.

## Question

Issue 609 item 1: a query with a list in `eq` read each range through an async iterator, one
awaited entry at a time, copied every key and value, and decoded the `eq` values on every entry.
Is a merge of parallel `rangeValues` calls faster?

## Where the time went

A Node CPU profile of the three goals, warm, after a replay of `tracker/goals` at size `small` on
the memory fs:

| goal | merge, inclusive | the rest |
|---|---|---|
| `triagePage` | 13% | 38% comment counts, 22% `getMany` of the documents |
| `labelPage` | 17% | 43% `getMany`, 23% the card joins |
| `myIssues` | 26% | 31% the card joins, 24% `getMany`, 8% `decodeEntries` |

Most of the merge's time was the scan itself: seeking each level, comparing keys. The await on
each entry and the iterator cost little.

## What was tried

| change | result | verdict |
|---|---|---|
| `Promise.all` of `rangeValues`, each capped at `offset + want`, values copied, then a sync merge that decodes only the entries it keeps | Node warm unchanged, two runs a side: `triagePage` 294 and 315 µs before, 295 and 287 after; Chrome below | rejected |
| the same, decoding each value in the scan with no copy | Node `myIssues` warm about 4% faster, but it parses entries the page drops, and a corrupt entry off the page then fails the read | not run in Chrome |
| pass `decodeEntries` the count of `eq` slots before the first list | Node `myIssues` 155 µs both ways; `queryEntries` alone 66 to 86 µs on both sides | rejected |

The Chrome A/B ran `node bench/cli.ts run tracker/goals --contenders docstore --size small --reps 1`
once per side in turn, 4 runs a side. `compare` marked none of the nine cells. Each cell is the
median with its range, in ms:

| goal | cold before, after | first before, after | warm before, after |
|---|---|---|---|
| `triagePage` | 6.05 (5.81–6.18), 5.92 (5.48–6.34) | 1.53 (1.52–1.55), 1.50 (1.48–1.56) | 0.547 (0.536–0.570), 0.549 (0.512–0.587) |
| `labelPage` | 4.87 (4.78–4.98), 4.71 (4.55–5.16) | 1.18 (1.12–1.37), 1.17 (1.14–1.41) | 0.372 (0.356–0.396), 0.362 (0.361–0.395) |
| `myIssues` | 3.92 (3.74–4.04), 3.86 (3.74–4.17) | 0.671 (0.664–0.734), 0.735 (0.686–0.759) | 0.308 (0.301–0.321), 0.302 (0.287–0.330) |

It marked 7 of 191 series, where chance alone marks about 6: store opens and phase wall times of
goals that read no list, all faster after, on paths the change did not touch.

## Why it did not help

- A cold read already overlapped the misses that matter. The old merge started every range's
  first `next()` at once, and a range's 51 small entries sat in one block per level. A scan read
  ahead from its second block, so a miss mid-scan, the one a range waited on alone, was rare.
- The change made each range read up to `offset + want` entries, against `offset + want` for all
  of them together, and copy each value it read. A card index included five fields, so `myIssues`
  copied its widest values for entries the page dropped.
- The leading `eq` values were one short string per entry, a few µs of a 50-entry page.

## Not measured

Size `large`, an `offset` past the first page, ranges that spanned more than one block per level, a
phone, and browsers other than Chrome.
