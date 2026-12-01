# Rehearsal: reads

Gold: `lsm` in this site (after `story`: related objects, measured connectors, no cursor). Kept: the soft gray well, one white card off the bottom with the ground shadow, kit chips, the kit's Connector and Roll, a badge that names a state. Changed: the card holds two lanes side by side (stacked on a phone), and in each lane a box that asks sits over the browser process, with the request going down one line and the answer coming up another.

Beats: 1 "first read" (async): a request chip runs down to the browser process, "look up", "open" (accent, opens rolls to 1), "read" light in turn, a bytes chip runs back up and lands in the tab as a result … 2 "second read" and 3 "third read": the same trip again, opens rolls to 2 and 3 … 4 "sync open": the worker's request runs down, "open" lights once (opens 1), the open file comes back and the worker shows an "open" badge, then the lines fade … 5 "sync reads": three reads tick in the worker, nothing crosses, the browser process dims. The poster is the end: 3 reads and 3 opens against 3 reads and 1 open. Plays once, about 12.6 s.

Captured: wide (640, on the post at 1280) and compact (358, at 390), light and dark, `--states` in light, dark and at 390, the reduced-motion poster in light, dark and at 390.

Gate: rehearsal passed (necessary, not sufficient: references/verify.md and the fresh eye in review.md still stand), on the wide loop in light and dark, the 390 loop in light and dark, and `--states` in light, dark and at 390.

Film:
- `uneven gutters: div.rd-box` (first layout, boxes side by side in a row) → each lane is a panel of its own (a fill, boxes 8px inside it, so about 94% of its width) → cleared.
- `loose stack: "browser process" above "look up"` → the title and its chips sit 4px apart in the box → cleared.
- `framing: section.rd-card runs only 8px past the bottom edge` → the lanes carry 48px of padding under their boxes, so the card runs well past → cleared.
- `near aligned: "browser process" and chip "look up" 9px apart` (and "worker" over "read") → stands: the offset is the chip's own padding, the chips share the title's left edge. Same as `lsm`.
- The request first outran the line it rides on (the Connector draws for about a second) → the lines are drawn from the first frame, so a request always has its line; the worker's lines fade once it holds the file.

Review (my own fresh-eye pass against `lsm` and the brief; the brief allowed no reviewer agent):
- A side-by-side row of two boxes per lane left a gray room with nothing in it and a long, thin arrow channel → lanes are columns, the arrows run between a box and the browser process under it, and the empty stretch under the worker says "no messages".
- The worker's chips ("open", three "read") overran their box → "open" is a badge at the box's top right, the three reads fit one line.
- The poster at the end of the sync lane shows no arrow and a dimmed browser process; the async lane keeps both arrows and rolls to 3. The count and the lines tell the story without reading the captions.
- Bytes chips in the tab were nearly invisible in dark → their bar is the accent at 85% on an accent-tinted chip.
- The one difference from `lsm`: here the same box (the browser process) appears in both lanes and does a lot in one and almost nothing in the other.

Assumptions: the steps follow `docs/research/async-read-overhead.md`, "What Chromium does", with its two stats and the seek folded into "look up", "open" and "read". The async lane's reply is the bytes through a pipe, the sync lane's is the open file handed to the worker. The browser process at the foot of the sync lane is dimmed after the open to say it is idle, not turned off.

Unresolved: nine real strings (async, sync handle, opens, tab, worker, browser process, look up, open, read), a little over the 6 to 8 the brief gave; "look up" is the one that could go.

Not checked: Safari, Firefox, a real phone, Replay pressed by hand, motion inside the film's sampling gaps (a run reports gaps over 27ms as inconclusive). Film stops at the post's stage only in a patched copy of `film.mjs` that scrolls to the figure and hides what is above it, because the stage mounts when it is near the viewport and a headless capture of a page this long is cut off at 390. No second reviewer saw it.
