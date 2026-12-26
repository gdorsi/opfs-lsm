# @opfs-lsm/automerge

An [automerge-repo](https://automerge.org/docs/hello/) storage adapter on [`@opfs-lsm/kv`](../kv/README.md).

```sh
pnpm add @opfs-lsm/automerge @opfs-lsm/kv @automerge/automerge-repo
```

```ts
import { Repo } from "@automerge/automerge-repo";
import { kvStorage } from "@opfs-lsm/automerge";
import { openDb } from "@opfs-lsm/kv";

const db = await openDb({ name: "automerge" });
const repo = new Repo({ storage: kvStorage(db) });
```

## Closing

```ts
await repo.shutdown(); // saves what is pending, leaves db open
await db.close();
```

Many packages can share one db, so the app that opened it closes it.

## Limits

- A key is at most 8 KiB, and a chunk at most 64 MiB, the most kv stores in one value. A larger write throws `ConstraintError`.
- A key segment with a lone surrogate throws `Error`, since it cannot round-trip through UTF-8.
