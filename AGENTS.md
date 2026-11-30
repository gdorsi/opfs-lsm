# AGENTS.md

The project is a prototype. Backward compatibility doesn't matter yet, and constraints can change when that buys performance.

Design principles for our packages:

- Read and write performance come first. Bundle size also matters.
- We are building a Db for web apps, benchmarks are a good help but above all we must favor things that help building a better UX
- Keep it simple.
- Consistency is guaranteed. Persistence is not.
- Before adding a cache, check whether an architectural change gets the same performance.
- If you can't, evaulate if the gain is worth the cost of having a cache

## Examples

The apps under `examples/` show how to build a web app on our packages, and test those packages the way an app uses them.

- Use each dependency the way its docs recommend. No custom workarounds.
- Build a complete, working web app with a polished UX.
- Make it look good, like a product someone would ship, not a test page.
- Write reference code: clean, small and idiomatic. People copy examples.
- Store data with our packages only. No switch to another storage, and no hooks, marks or options that exist for a benchmark.
- Keep the app's core testable without the UI, and test it. A test that fails because of our package is a bug in the package.

## Format changes

A change that makes stored data read differently, such as a kv or docstore format or the LinearLite demo's schema, raises `DATA_VERSION` in `examples/linearlite-docstore/src/main.tsx` and in `examples/linearlite-tanstackdb/src/app/open.ts`. Each demo then opens a fresh database for returning visitors and frees the old one. `pnpm check:data-version` fails until both are raised for a change of a kv or docstore format constant; `node scripts/check-data-version.mjs --write` then records the new formats in `examples/data-version.json`.

## Bundle size

A number that page code names is a member of its module's `const enum K`, not a top-level `const`: `tsc` writes the literal at each use. Vite's client build does not inline a top-level `const` (see [bench/README.md](bench/README.md#bundle-size)).

## Benchmarks

`bench/` measures the packages, never the example apps. A new access pattern becomes a goal on a dataset, with one workload owning each pattern (see [bench/README.md](bench/README.md), "Goal workloads"). The results tables of [docs/benchmarks.md](docs/benchmarks.md) are generated from the runs committed under [docs/results/](docs/results/): add a row to `bench/docs-tables.ts` and run `node bench/cli.ts docs` (see bench/README.md, "Publishing a run").

## Worktrees

Create worktrees inside `.claude/worktrees/` in the repository, never change code in the main worktree.

## Dev servers

`pnpm dev <site|example>` starts the docs site or an example app, or reuses the one this checkout already runs. The server keeps running after your session ends, and the command prints its URL and log file.

`pnpm tunnel <site|example>` builds the app, serves the build and prints a public HTTPS address for it, to open the app on a phone or another machine. It runs until it is stopped, and it needs `cloudflared` on the PATH.

## Docs

Docs show more than they tell. Every page, a README included, uses as little text as it can and as many code examples, diagrams and images as it can.

- **Code first.** Start each section with an example a reader can copy and run. The text says only what the code cannot show.
- **Draw each mechanism.** Show a flow, a layout or a change of state as a figure (`<!-- figure: name -->`, from `site/.vitepress/theme/figures.ts`) or an image, not as a paragraph.
- **Cut text.** Write one or two sentences between code blocks. Use a list or a table, not a paragraph. A change that adds text cuts text elsewhere on the page.

## docs/design.md

[docs/design.md](docs/design.md) describes the kv engine as it is now: the formats on disk, the protocols, the invariants and the platform assumptions. Keep it a reference:

- **Describe the present only.** No history, no "used to", no story of how a number was tuned. When behavior changes, rewrite the paragraph instead of adding one next to it.
- **No measurements.** Benchmark numbers, sweeps and comparison tables go in `docs/research/`. The design doc states the choice and gives at most one sentence of why.
- **No tour of the code.** No file paths, function names or class names. Name only what a user or the disk sees: API options, store and file names, lock and channel names, error names.
- **Say each fact once**, in the section that owns it. Other sections link to it.
- **A mechanism gets what a reimplementer needs**: the format, the steps, the invariant. Proofs, liveness arguments and test descriptions go in `docs/verification.md` or `docs/research/`.
- **Edit in place.** A change that adds lines should cut lines elsewhere, or move a topic to its own file and link it.

## docs/research

[docs/research/README.md](docs/research/README.md) lists every research note with its status and its learning in one row. Read it before a performance experiment or a design change, to see what was already tried. Open a note only for its numbers or its reasons. A note is dated evidence. When it disagrees with the code or with design.md, the note is the stale one.

A PR that changes a verdict updates the note's `Status:` line and its row. The README's "Write or change a note" has the rules, and `pnpm check:docs` checks the ones a script can.

## Verification

[docs/verification.md](docs/verification.md) is the source of truth for which skill to run, the command order, and what a pass looks like. The skills under `.agents/skills/` hold the property list and the feature recipes.

## Static checks

`pnpm static` runs oxlint (`.oxlintrc.json`), `lint:engine` (asc `--pedantic` and dead code over the AssemblyScript engine, which oxlint and fallow cannot parse), `check:docs`, and fallow dead-code detection (`.fallowrc.json`). CI runs all four in the `static` job. If fallow reports a new script entry point as unused, add it to `entry` in `.fallowrc.json`. oxlint rejects `fake-indexeddb` imports under `bench/`, which must run on real IndexedDB; see bench/README.md. The repository's own oxlint rules are in `scripts/oxlint-plugin.mjs`.
