---
"@opfs-lsm/tanstack-query": minor
---

`name` and `maxAgeMs` move into a store that `preload`, `restore` and the persister share, so they always read the same database and expire results at the same age. Create it once with `queryStore({ name, maxAgeMs })`, exported from both entry points, and pass it to each:

```ts
const store = queryStore(); // from "@opfs-lsm/tanstack-query/preload"
preload(store); // was preload(href, { name })
await restore(queryClient, store, { schemaFor }); // was restore(queryClient, { schemaFor, name, maxAgeMs })
const cache = createQueryPersister({ store }); // was createQueryPersister({ name, maxAgeMs })
```

`createQueryPersister()` with no store still uses the database `"qc"` and 7 days.
