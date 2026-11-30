# Rehearsal: lsm

Gold: `stack` in this site (after `story`: related objects, measured connectors, no cursor). Kept: the soft gray well, white surfaces with the ground shadow, mono keys, the kit's Connector, a badge that names a state. Changed: keys are chips in one line, so order reads left to right; the log and the table are two halves of one card, and the sorted files sit under a rule in the same card, which runs off the bottom. On a phone the write sits between the log above and the table below, inside the card.

Beats: 1 "write kiwi": appended at the end of the log, placed between apple and mango in the table … 2 "write cherry": the same, and the table shows "full" … 3 "save": the arrow draws to the files and file 2 (apple cherry kiwi mango) opens on top, then the log and the table empty … 4 "compaction": file 3 (all seven keys) opens on top while files 2 and 1 dim, then they close … 5 plum, banana, date: the log holds them in arrival order, the table as banana, date, plum. The poster is the end. Plays once, about 11.5 s.

Captured: wide (640, on the post at 1280) and compact (358, at 390), light and dark, `--states` in light and dark, the reduced-motion poster in both looks, and the real post at 1280 and 500 in both looks after it played.

Gate: rehearsal passed (necessary, not sufficient: references/verify.md and the fresh eye in review.md still stand), on the wide loop, the 390 loop, and `--states` in light and dark.

Film:
- `uneven gutters: section.lsm-card` (three separate cards, then a memory card above a files card) → one card holding the log, the table and the files, off the bottom → cleared.
- `spills its slot` (390) on keys that wrapped to a second line in a flex row → the phone design keeps each line of chips unwrapped: the log and the table run full width, and file 3 splits its keys into two lines of its own → cleared.
- `jump: … y +30px` (390) when a wrapped chip line grew the card → gone with the same change.
- `loose list: rows inside div.lsm-files` → the header was counted as a row of the list; the rows sit in their own list → cleared.
- `uneven padding` and a header 6px short of its padding → the files header is content-box → cleared.
- `settle snap: span.ss-chip-slot.lsm-key … 8.9px` → stands. A probe of every chip slot per frame shows it on hidden, zero-width slots carried by a neighbor's opening width; the visible chips move 8 to 9px a frame for the whole transition with no hop. Not a gate line.
- `touching: placeholder span.ss-bar … 6px` (390) → stands: the filler chips keep the real chips' 6px gap.
- `near aligned: "log (WAL)" and chip "mango" 9px apart` → stands: the offset is the chip's own padding; the chips share the title's left edge.

Review (my own fresh-eye pass against `stack` and the brief; the brief allowed no reviewer agent):
- The "full" badge sat over "table in memory" → it follows the title, the "key order" note at the right.
- Lists in tall cards left voids under two keys → chips in one line, cards no taller than their content, and the files list ends in two filler rows of older files that run off the bottom.
- The poster ended on two keys (plum, banana), a weak contrast → a third write, date, so the log reads plum banana date and the table banana date plum.
- The strip went blank when the log emptied → it keeps the latest write.
- The one difference from `stack`: keys are chips in a line, not rows in a list.

Assumptions: the keys are fruit names so their order is obvious to anyone. The table holds four keys; a real engine flushes by size. Compaction here merges the newest file with one older file; a real engine picks files by level and overlap. The filler rows stand for older, bigger files and carry no words.

Unresolved: the wide write strip is a wide bar with two words, as `stack`'s tab is.

Not checked: Safari, Firefox, a real phone, Replay pressed by hand, motion inside the film's sampling gaps (every run reports gaps over 27ms as inconclusive). No second reviewer saw it.
