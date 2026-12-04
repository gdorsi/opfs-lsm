# AGENTS.md

opfs-lsm is a database for web apps: `@opfs-lsm/kv` on OPFS and IndexedDB, `@opfs-lsm/docstore` on kv, adapters for TanStack DB, Yjs and Automerge, and example apps. It is a prototype: backward compatibility does not matter, and constraints can change when that buys performance.

Before you finish, run `pnpm verify:plan` and the checks it lists, `pnpm test` and `pnpm static` among them.

## Design principles

- Read and write performance come first. Bundle size also matters.
- Favor what makes a better UX for the apps built on us. Benchmarks help, but they are not the goal.
- Keep it simple.
- Consistency is guaranteed. Persistence is not.
- Before adding a cache, check whether an architectural change gets the same performance. If none does, weigh the gain against the cost of the cache.

## Examples

`examples/` holds reference web apps on our packages. They test the packages the way an app uses them, and people copy them.

- Use each dependency the way its docs recommend. No workarounds.
- Make a complete app with a polished UX that looks like a product, in clean, small, idiomatic code.
- No hooks, marks or options that exist for a benchmark.
- Keep the app's core testable without the UI, and test it. A test that fails because of our package is a bug in the package.

## Benchmarks

`bench/` measures the packages. A new access pattern becomes a goal on a dataset, with one workload owning it ([bench/README.md](bench/README.md), "Goal workloads"). Run one bench at a time, on a quiet machine.

## Docs

Docs show more than they tell. Start each section with an example a reader can copy and run, draw a mechanism as a figure (`<!-- figure: name -->`) instead of a paragraph, and write one or two sentences between code blocks. A change that adds text cuts text elsewhere on the page.

[docs/design.md](docs/design.md) describes the kv engine as it is, for a reimplementer: the formats on disk, the protocols, the invariants. Name only what a user or the disk sees, say each fact once in the section that owns it, and rewrite a paragraph instead of adding one next to it.

Read [docs/research/README.md](docs/research/README.md) before a performance experiment or a design change: it lists what was tried. A note is dated evidence, so when it disagrees with the code, the note is stale. A change of verdict updates the note's `Status:` line and its row.
