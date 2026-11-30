# Large values

A value over 1 MiB is stored apart from its WAL record, as a row of its own in IndexedDB. Runs,
compaction and the broadcast carry a reference to it. What the engine promises around it is in
[design.md](design.md#large-values).

```ts
const db = await openDb({ name: "photos" });

await db.put(key, jpeg);            // 24 MiB: one put, one ack, readable from every tab
const bytes = await db.get(key);    // one IndexedDB read, a copy the caller owns
await db.put(key, edited);          // the first 24 MiB are freed once no reader can reach them

db.changes((event) => {
  if (event.kind !== "append") return;
  for (const op of event.ops) {
    if (op.type === "putLarge") void db.get(op.key).then(show);   // the event carries no byte of it
  }
});
```

| Call | Value up to 1 MiB | Value over 1 MiB |
|---|---|---|
| `put`, `batch`, `tx.put` of an `update` | in the record | beside the record, in the same transaction |
| `get`, `getMany`, `range`, `view`, `update` | from memory or a cached block | one IndexedDB read per value and per call, never cached |
| `count`, `offset`, entries past `limit` | no value is copied | no value is read, unless `valueContains` must match it |
| `range({ valueContains })` | matched in the block | read, then matched, once the entry is known to be live |
| `changes()` | `{ type: "put", key, value }` | `{ type: "putLarge", key }` |

## Where the bytes are

```tree
IndexedDB  "opfs-lsm-wal/<name>"
  └── wal    seq       -> bytes   the record: for a large put, its key
             [seq, at] -> bytes   the value of the at-th large put of record seq
```

An array key sorts after every number, so a range of seqs never reads a value, and a write under
one does not move the key generator. A reference `[seq, at]` is never reused: seqs are not.

| Where | A large put is |
|---|---|
| WAL record | op type 2: the key, no length and no bytes. `at` is its place among the record's large puts, from 0. |
| Memtable | a put row with no value, and what loads `[seq, at]`. It counts its key and 256 bytes. |
| Run | a record of tag 3 whose value is `u32 at` ([sst-format.md](sst-format.md#record)). It sorts, shadows and is covered as a put. |
| Manifest | one reference per large put a run holds ([manifest-format.md](manifest-format.md)). |

## Write

1. The batch copies each value over 1 MiB aside and keeps an op with the key and `at`.
2. The group commit adds the record. In the event that tells its seq, it adds each value under
   `[seq, at]`, in the same transaction.
3. A group with a large value commits after those adds, one round trip later than other groups.
4. An `update` that writes in its own transaction knows its seq, and adds the values before it commits.

The record and its values commit or abort together. A group refused for space is added again with its values.

## Read

1. The read finds the newest version of the key, as for any value.
2. For a large put it asks the page cache for `[seq, at]`. The cache starts one IndexedDB read,
   shares it with every read that asks meanwhile, and keeps nothing: a large value never evicts a block.
3. The read waits and runs again, holding the state it started on. A value that is gone fails
   the read with `CorruptDatabaseError`.

A scan loads a value when it reaches the entry it hands out. `valueContains` takes every large put
as a candidate, drops the dead and the shadowed ones, then loads and matches the rest.

## Flush and compaction

- A flush folds a large put into a tag 3 record. A large put counts 128 KiB toward the flush
  trigger, whatever its size, so a database that writes only large values still flushes.
- A flush chunk that holds a large put first commits one `meta` key, `valuesSynced`, at durability
  `"strict"`. Every append it folds is then on disk before a run refers to a value.
- A merge copies the 4 bytes. Its output lists the references of the large puts it kept.

## Pins

A tab holds a shared Web Lock for each state it can read.

| Lock | Held |
|---|---|
| `opfs-lsm-open/<name>` | by `openDb`, from before it reads either store until it resolves |
| `opfs-lsm-pin/<name>/<generation>.<ingestedThrough>` | while a handle, a `view`, a scan or a read that waits holds that state |

- A tab asks for the pin of a state before it can read the state, and lets go of the pin of the
  state it leaves after that.
- A state whose generation is recorded again past other seqs, as a destroy does, takes a new pin.
- The host counts a lock from the moment it is asked for.

## Freeing a value

A stored value is referred to while its record is past `ingestedThrough`, or a run of the recorded
manifest lists it. After each sweep, and 60 s after a tab opens, the host notes the values nothing refers to. It deletes one only when:

1. It has been unreferenced for 60 s.
2. Every pin names the recorded state, and no tab is inside `openDb`.
3. `m/` holds the recorded manifest and no other.
4. The recorded state is unchanged in the transaction that deletes.

While values wait, the host runs a pass when the first is due, and again after another 60 s when a
tab loading a generation holds the reclaim lock. A long `view`, a scan left open or a frozen tab
delays the delete and nothing else.

## Recovery

A manifest other than the recorded one is intact only when every value it lists is stored
([design.md](design.md#the-invariant)). IndexedDB can have lost the append that stored one, or
kept a delete while OPFS lost the manifest that dropped the reference. Recovery skips such a
manifest and takes the newest intact one before it.

`dangerousDestroy` leaves the values to the next passes. `destroyDb` deletes them with the WAL database.

## Costs

| Case | Cost |
|---|---|
| A value over 64 MiB, or a batch with over 64 MiB of large values | `ConstraintError` |
| A read of a large value | an IndexedDB read and a copy, every time |
| An overwritten or deleted large value | stored until a merge drops its record, then 60 s more. A key overwritten again and again keeps every value of the last 60 s, and each older one that no merge has dropped yet |
| The browser throws the WAL database away | the values go with it: the open reads the newest manifest that lists none |
| A power loss keeps a delete and loses OPFS writes older than 60 s | the open reads an older log prefix |
| A host that writes no file, or a browser with no Web Locks | no value is ever freed |
