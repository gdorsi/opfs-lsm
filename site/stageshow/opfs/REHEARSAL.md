# Rehearsal: opfs

A still: it shows its one frame at once, with no script, no entrance and no Replay (it is in `STILLS` in `site/.vitepress/theme/figures.ts`, which `Illustration.vue` reads).

Gold: `stack` in this site, and the `lsm` scene beside it on the post. Kept from them: the soft gray plate with its 12px corners and no border line, mono API names, the kit's `Row` and `Badge`, hairline rules. Changed: no cards and no connectors. Two columns split by a rule, "Async API" and "Sync API", each a header (title, and where it runs) over three calls with their result badges. The columns share their rows, so each hairline runs level across both and the picture reads as a table. On a phone the columns stack, a rule between them.

Content: async `file.slice()` "reads a range", `createWritable()` "writes a copy", `close()` "copy replaces file". Sync `createSyncAccessHandle()` "locked", `read()  write()` "in place", `createSyncAccessHandle()` from "a second opener" "refused".

Captured: `--still --gate` at 1280 (wide, 640) and 390 (compact, 358), each in light and dark; the real post at 1280 and 500 in both looks, each in a fresh Chrome profile; the content's measured height against its `SIZES` box at both layouts (183 of 204, and 361 of 378).

Gate: rehearsal passed (necessary, not sufficient: references/verify.md and the fresh eye in review.md still stand), on all four stills.

History, each change asked for after a look at the real page:
- An animated card with two halves, the calls lighting in order over a strip of file blocks. Asked: a still, with no outside frame.
- A frameless still of the two columns. It read as article text. Asked: drop the file strips, line the rows up as a table, and put it on the filled plate so it reads as a figure and pairs with `lsm`. A three-column table with row labels was built in between and dropped: the columns keep the earlier style.

Film (earlier versions): `uneven gutters: div.op-file` on the sunken file box, and `framing:` lines on the frameless still at 390. Both went with the file strips and the plate.

Review (my own fresh-eye pass on the stills and the page shots; the brief allowed no reviewer agent):
- The eye lands on the two titles, then reads down each column; the rows line up, so "reads a range" sits level with "locked" and "copy replaces file" with "refused".
- The one difference from `stack`: two lists on the plate instead of cards on it.

Assumptions: "a second opener" stands for any other context asking for a sync handle on the same file.

Unresolved: on doc pages at 390 the compact stage draws at 0.955, because the page's figure has no negative inline margin there, so the 358 design gets a 342 column. The `lsm` and `stack` scenes do the same.

Not checked: Safari, Firefox, a real phone, a screen reader reading the `FIGURES` text.
