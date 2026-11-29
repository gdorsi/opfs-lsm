# LinearLite on TanStack DB

An issue tracker with a list, a board and issue pages, built on TanStack Start with Solid 2, TanStack DB and `@opfs-lsm/tanstack-db`, with kv underneath. [DESIGN.md](DESIGN.md) describes the app.

```sh
pnpm --filter "@opfs-lsm/example-linearlite-tanstackdb^..." build
pnpm --filter @opfs-lsm/example-linearlite-tanstackdb dev
```

## Solid 2

The UI is Solid 2 with `@tanstack/solid-start` and `@tanstack/solid-router` 2.0.0-rc.12, the first releases that accept it. `@tanstack/solid-db` still needs Solid 1: its Solid 2 release is [TanStack/db#1728](https://github.com/TanStack/db/pull/1728). Until it ships, `src/app/live.ts` holds a `useLiveQuery` with the same call, and the hooks import that. Swapping it is the import, plus dropping the `key` option that the app's `useLiveQuery` takes for rows that are not matched by `id`.

## The home page demo

The docs site frames this app on its home page. `vite build --mode demo` builds it as a static page for the path `/demo/`. Its server is the example's in-memory one (`src/server/memory.ts`), which runs in a dedicated WebWorker of the page and makes its issues as the sync pulls them. Any other build leaves that code out. The page's address carries `count`, the number of issues (100,000 by default), and `theme=dark`, which keeps the dark look on a light system. The app frees the databases the site's earlier demos stored, on every load.

`src/demo/protocol.ts` lists what the app and the page that frames it post to each other. The app reports how it opened, how its sync goes, and how long a filter took, and the page answers with `delete` for "Start over".

## Timings

The app times itself and posts each figure to the page that frames it.

- **Open** starts once the kv wasm module is loaded, at the call that opens the database. It ends when the app has read the state of its sync, which is when the model is ready to serve the list.
- **First rows** starts at the same call as Open. It ends when the list has drawn its first rows. A first visit and a reload measure the same work: open kv, open the model, read and draw the first page.
- **Filter** starts when the list asks for rows under a new filter, sort or search, and ends when the list has drawn the first rows of the new view.
- **Write** is the time from an empty database until the sync has stored every issue. The in-memory server's worker makes the issues meanwhile, as the sync asks for them, so their making is part of it.

## Telemetry

A build made with `VITE_EVERR_INGEST_ENDPOINT` set sends the timings and the browser's signals to Everr, as the service `opfs-lsm-demo` (`src/demo/telemetry.ts`). `post()` in `src/demo/protocol.ts` turns each timing into one event, through its `KPIS` table:

- `linearlite.open` from `opened`, with `linearlite.issues`, the issues the database held when it opened (0 on a first visit).
- `linearlite.first_rows` from `first-rows`.
- `linearlite.filter` from `filter`. The search text stays out.
- `linearlite.write` from `generated`, with `linearlite.count`.

Each event carries its time as `linearlite.duration_ms`. A message type with no entry in `KPIS` fails the type check. `failed()` records each error the app catches once. To run the demo alone against a local collector:

```sh
VITE_EVERR_INGEST_ENDPOINT=<otlp-url-from-status> pnpm --filter @opfs-lsm/example-linearlite-tanstackdb exec vite --mode demo
```

Telemetry stores nothing in the browser. The SDK keeps its session id in memory, so the id lasts for one page load, and the records cannot count visitors or follow one. A browser that sends Global Privacy Control or Do Not Track turns telemetry off, and `record()` and `report()` then do nothing. `src/demo/telemetry.ts` posts each batch itself and first removes these attributes, which help tell visitors apart:

- `everr.visitor.id`
- `everr.screen.width` and `everr.screen.height`
- `everr.timezone`
- `browser.language`

The page URL keeps its query, which holds only `db`, `count` and `theme`. The docs site frames the demo without a referrer, so the query of the site's own address does not reach it. Each request still reaches Everr's ingest from the visitor's IP address, as any web request does, and the records still carry the user agent, the page URL and the referrer.

The docs site's README holds the configuration, the other events, why each attribute is removed, and the local and production setup, in [Telemetry](../../site/README.md#telemetry).
