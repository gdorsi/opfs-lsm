# LinearLite on docstore

An issue tracker that lives in the browser only: a list, an issue page with edits, and new issues, built on [`@opfs-lsm/docstore`](../../packages/docstore) with kv underneath. There is no server and no sync. The views are [Solid 2.0](https://docs.solidjs.com) components. They read docstore's live queries through Solid's `from()`, which turns a subscription into a reactive value. The docs site frames it on its home page. For the full app, with sync and a board, see [LinearLite on TanStack DB](../linearlite-tanstackdb).

```sh
pnpm --filter "@opfs-lsm/example-linearlite-docstore^..." build
pnpm --filter @opfs-lsm/example-linearlite-docstore dev
```

On first load it holds no issue. **Generate** makes 100,000 issues in a dedicated WebWorker (a background thread of the page), which hands them over in batches as it makes them. The page writes each batch in one transaction: 200 issues first, so the list has rows at once, then 2,000 at a time. The Data menu at the end of the toolbar holds two more actions. **Generate more** appends as many again, with new ids, beside the issues already stored, and a bar along the toolbar's bottom edge shows its progress. **Delete the data** deletes every issue and reloads the page. Other tabs then show an empty list. `?count=` changes how many, and `?db=` names the database.

## Reads

An issue is one document, declared with a [valibot](https://valibot.dev) schema, and the document type is inferred from it. Each order of the list has an index on the fields it sorts by, and one table in `src/model.ts` lists those fields for both the indexes and the queries.

```ts
const SORT_FIELDS = {
  modified: ["modified"],
  created: ["created"],
  status: ["status", "priority", "modified"],
  priority: ["priority", "status", "modified"],
} as const satisfies Record<Sort, readonly (keyof Issue)[]>;

issues: collection(Issue)
  .text("byModified", SORT_FIELDS.modified, "title")
  .index("byCreated", SORT_FIELDS.created)
  .index("byStatus", SORT_FIELDS.status)
  .index("byPriority", SORT_FIELDS.priority),
```

The list is two queries built from the filter in `src/list.ts`: one per page of 50 rows, and the same `where` without an order for the total.

```ts
const matching = (issues: Issues, { status, priority, q }: Filter) =>
  issues.where({
    status: status.length > 0 ? status : undefined,
    priority: priority.length > 0 ? priority : undefined,
    title: { match: q },
  });

export function pageOf(issues: Issues, filter: Filter, page: number) {
  let list = matching(issues, filter);
  for (const field of SORT_FIELDS[filter.sort]) list = list.orderBy(field, filter.dir);
  return list.offset(page * PAGE).limit(PAGE);
}
```

The search keeps a title when every word of the query lies inside one of its words, whatever the case. "export tab" finds "Exporting tables is slow", and "csvexport" does not find "Fix the CSV-export of tabs", since a word ends at the hyphen.

docstore picks the index each query reads. This table is `explain()` of each list: its `docs` for a page at any offset, and its `count` for the total.

| List | By modified | By created | By status | By priority | Total |
|---|---|---|---|---|---|
| No filter | `byModified` | `byCreated` | `byStatus` | `byPriority` | `byCreated`, entries |
| One status | `byStatus`, each priority | `byCreated`, filtered | `byStatus` | `byStatus` | `byStatus`, entries |
| Several statuses | `byStatus`, each priority | `byCreated`, filtered | `byStatus`, 2 ranges | `byStatus`, each priority, 2 ranges | `byStatus`, entries |
| One priority | `byPriority`, each status | `byCreated`, filtered | `byPriority` | `byPriority` | `byPriority`, entries |
| Several priorities | `byPriority`, each status | `byCreated`, filtered | `byPriority`, each status, 2 ranges | `byPriority`, 2 ranges | `byPriority`, entries |
| Status and priority | `byStatus` | `byCreated`, filtered | `byStatus`, 4 ranges | `byStatus`, 4 ranges | `byStatus`, entries |
| Search | `byModified` | `byCreated`, filtered | `byStatus`, filtered | `byPriority`, filtered | `byModified`, entries |
| Search and a filter | `byModified`, filtered | `byCreated`, filtered | `byStatus`, filtered | `byStatus`, filtered | `byStatus`, filtered |

| In a cell | What the read does |
|---|---|
| An index alone | Reads the page in the list's order, and passes over the rows before it as index entries, without their documents. |
| each priority, each status | The filter leaves that field of the index open. The read first finds the values it holds, one seek per value, then reads as above. |
| 2 ranges, 4 ranges | Reads that many ranges of the index, one after the other. |
| filtered | The index holds issues the list does not, so the read takes their documents too, from the start of the list, and keeps the ones that fit. When its first page finds few, it turns to the index of the filter or of the search, if that one holds fewer issues than the read has left. |
| entries | Counts index entries and reads no document. |

The view in `src/issues.tsx` draws only the pages scrolled to. Each page in view is a component that watches its own query, and shows placeholders until its rows are read. `live` in `src/live.ts` turns a watch into a Solid accessor with `from()`:

```tsx
function Page(props: { app: App; at: number; from: number; to: number }) {
  const rows = live(() => props.app.page(props.at));
  const stale = () => isPending(() => rows());
  return (
    <Repeat from={props.from} count={Math.max(0, Math.min(props.to, rows().length) - props.from)}>
      {(i) => <Row at={props.at * PAGE + i} issue={rows()[i]!} stale={stale()} app={props.app} />}
    </Repeat>
  );
}
```

`props.app.page` reads the filter, a signal, so a change of filter moves each watch to the new query. Until the new rows are read, the page keeps its rows, dimmed. A row element stays at its place and shows the issue there, and an issue that did not change is the same object as before, so an edit redraws only its own row. The total is a `watchCount` of the same filter.

An issue's description and comments are one document of a second collection, `details`, under the issue's id. It is generated from the issue and stored the first time the issue is opened, so generating 100,000 issues writes no description.

## Writes

Each edit of a title, a status or a priority is one `modify` of the issue. A new issue is two writes: its description, then the issue. Every write goes through the collection's schema, which rejects a document of another shape and stores nothing.

No code in the app follows a write. Each page in view and the total are watched queries, which read again after a write that may change them, whether this tab or another made it. The total of a list without a search follows each write with no read. The issue page watches a query by id, so it follows the same writes. Generated issues arrive the same way: after each batch the pages in view read again, and the total moves.

`pnpm --filter @opfs-lsm/example-linearlite-docstore test` checks the queries and the writes without the page, in `src/list.test.ts`. It compares each page and total, under each filter, sort and search, with a filter and a sort over every stored issue. Two handles on one database stand in for two tabs: a write from one shows up in a page and a total the other watches.

## Timings

The app times itself and posts each figure to the page that frames it (`src/protocol.ts`).

- **Open and read first rows** starts when the app's script loads. It ends when the store returns the first 50 issues, before they are drawn. A first visit and a reload measure the same work: finish the kv wasm download that the HTML started, compile the module, open kv, open the document store, read the page and count the list.
- **Read a filtered page** starts when a filter, the sort or the search changes and ends when the store returns the first page of the new list, before it is drawn.
- **Write** is the time the transactions took, each from its call to its acknowledgement. The worker generates the next batches meanwhile.

## Telemetry

A build made with `VITE_EVERR_INGEST_ENDPOINT` set sends the timings and the browser's signals to Everr, as the service `opfs-lsm-demo` (`src/telemetry.ts`). `post()` turns each timing into one event, through the `KPIS` table in `src/protocol.ts`:

- `linearlite.open` from `opened`.
- `linearlite.first_rows` from `first-rows`.
- `linearlite.filter` from `filter`, with the index the first page read as `linearlite.read_path`, and whether that read was ordered and exact as `linearlite.read_ordered` and `linearlite.read_exact`, all from the `docs` of the query's `explain()`. The search text stays out.
- `linearlite.write` from `generated`.

Each event carries its time as `linearlite.duration_ms`. A message type with no entry in `KPIS` fails the type check. `failed()` records each error the app catches once. To run the app alone against a local collector:

```sh
VITE_EVERR_INGEST_ENDPOINT=<otlp-url-from-status> pnpm --filter @opfs-lsm/example-linearlite-docstore dev
```

Telemetry stores nothing in the browser. The SDK keeps its session id in memory, so the id lasts for one page load, and the records cannot count visitors or follow one. A browser that sends Global Privacy Control or Do Not Track turns telemetry off, and `record()` and `report()` then do nothing. `src/telemetry.ts` posts each batch itself and first removes these attributes, which help tell visitors apart:

- `everr.visitor.id`
- `everr.screen.width` and `everr.screen.height`
- `everr.timezone`
- `browser.language`

The page URL keeps its query, which holds only `db`, `count` and `theme`. The docs site frames the demo without a referrer, so the query of the site's own address does not reach it. Each request still reaches Everr's ingest from the visitor's IP address, as any web request does, and the records still carry the user agent, the page URL and the referrer.

The docs site's README holds the configuration, the other events, why each attribute is removed, and the local and production setup, in [Telemetry](../../site/README.md#telemetry).
