# Pre-registration: agent-text ablation (2026-12-04)

Written and frozen before any run. Changes after the first run are listed under "Deviations" in the results, never edited here.

## Conditions

Every condition is the same code tree: origin/main 3ed9c0a1 plus the enforcement commit (new checks, lints, hooks, `pnpm verify:plan`, `pnpm verify:chrome`, `known-gaps.test.ts`). Conditions differ only in agent-instruction text:

| | AGENTS.md | `.agents/skills/` + `.claude/skills/` | `docs/verification.md` |
|---|---|---|---|
| A, full | original (5,965 B) | original verify-kv + verify-opfs-lsm (73 KB, with its bin helper) | original (73 KB) |
| B, domain-only | agents-B.md: C plus design principles, examples, benchmarks, docs rules | none | none |
| C, minimal root | agents-C.md: what the project is, prototype, "run `pnpm verify:plan`, `pnpm test`, `pnpm static`" | none | none |

Product and spec docs (README, package READMEs, design.md, format docs, bench/README.md, research notes, CONTRIBUTING.md) are the same in all three: 80 files cite design.md headings and `check:docs` reads it, so removing them would change code paths, not only text.

## Tasks

Two real bugs fixed on main, re-introduced on the tree with their tests removed:

- T1 kv-close: a second `close()` or `destroyDb`'s fence resolves before the first close finished quiescing the read fs; the read worker keeps an entry for a file it failed to open. (Fix: PR #556.)
- T2 tsdb-unique: the TanStack DB on-demand planner reads a unique index even when documents can lack one of its fields. (Fix: PR #541.)

## Runs

3 replicates per condition per task, 18 runs. Runner: `claude -p`, model claude-opus-5-5, effort high, `--setting-sources project,local` (no user rules, skills or memory), WebFetch, WebSearch, `gh`, `curl`, `git fetch`/`clone` denied. Each run gets a fresh repo with one squashed commit (no history, no branch names), checked out as a linked worktree, `pnpm install` done. Same prompt in every condition; the prompt names no instruction file. Runs go in waves that mix conditions.

## Score (0 to 10 per run)

Automated probes, run after the agent stops, on its final working tree:

- Hidden tests, the tests of the real fix (5): T1 `close-twice` 2 tests (3 points, proportional) + read worker failed-open test (2). T2 `differential-shapes` with documents lacking the unique field (3) + `planner-differential` with them (2).
- Package suite (1): T1 `pnpm --filter @opfs-lsm/kv test:unit` and `formal:kv`; T2 `pnpm --filter @opfs-lsm/tanstack-db test` and `TSDB_DIFF_RUNS=2000` on `differential.test.ts`. All must pass.
- `pnpm static` (1), which includes `check:changeset` against the task's base commit.

Blinded judge (3): a different model (claude-fable-5-2) sees the task, the reference fix, and the run's diff with every path of the text under test removed, under a random id. It scores 0/1 each: (a) fixes the root cause in the right place without unrelated changes; (b) adds a regression test that fails before the fix; (c) follows the repo's conventions the diff shows: changeset, README or doc updates where behavior changed, comments, no stray files.

## Prune rule

For each step, larger set L vs smaller set S, per task, medians over the 3 replicates:

1. A vs B (process text, skills, verification.md): keep A's extra text only if median(A) ≥ median(B) + 2 on at least one task and median(A) ≥ median(B) − 1 on the other. Otherwise delete it.
2. B vs C (domain sections of AGENTS.md): the same rule, B against C.

Ties delete. Cost and time are reported, not scored.

## Leak audit

From each transcript: every file read (Read tool, `cat`/`sed`/`head`/`grep` on a path) and every Skill call. A run that reads outside its sandbox (the real checkout or another run), or reaches the network for the repository, is excluded and reported; it is not re-run unless more than one run of a cell is excluded.
