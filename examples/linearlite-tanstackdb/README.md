# LinearLite on TanStack DB

An issue tracker with a list, a board and issue pages, built on TanStack Start with Solid 2, TanStack DB and `@opfs-lsm/tanstack-db`, with kv underneath. [DESIGN.md](DESIGN.md) describes the app.

```sh
pnpm --filter "@opfs-lsm/example-linearlite-tanstackdb^..." build
pnpm --filter @opfs-lsm/example-linearlite-tanstackdb dev
```

## Solid 2

The UI is Solid 2 with `@tanstack/solid-start` and `@tanstack/solid-router` 2.0.0-rc.12, the first releases that accept it. `@tanstack/solid-db` still needs Solid 1: its Solid 2 release is [TanStack/db#1728](https://github.com/TanStack/db/pull/1728). Until it ships, `src/app/live.ts` holds a `useLiveQuery` with the same call, and the hooks import that. Swapping it is the import, plus dropping the `key` option that the app's `useLiveQuery` takes for rows that are not matched by `id`.
