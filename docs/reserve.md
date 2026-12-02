# Reserve

How the host keeps the reserve file, what it does when the browser refuses a write, and how a tab
frees space when asked. What the reserve promises is in [design.md](design.md#reserve).

The hosts of a database share one reserve ([Several hosts](#several-hosts)). Each tab asks
for a size, 24 MiB unless a test asks for another, and the target is the largest that an open tab of
any host asked for. With a target of 0 the host keeps no file and makes no offer.

**File.** `opfs-lsm/<name>/reserve` holds as many zero bytes as the target. The bytes are written, not
left by a truncate: a sparse file holds quota and no disk blocks, and a full disk refuses a write
as a full quota does. The host writes the file inside the exclusive section of a flush, so a fill
and a flush never overlap. `openDb` does not write it, and `destroyDb` removes it with the folder.
A fill that a crash cut off can leave `reserve.crswap`, which the host removes when it next looks
at the file.

**Settle.** A compaction pass that finds nothing left to plan settles over its manifest. A pass
runs after each flush, and 2 s after the last write or `openDb` unless its settle would change nothing. A
pass that stops at its step limit settles nothing: under heavy writes the reserve waits for a
pass that finishes.

**States.** Each database has one of four states, saved under the `meta` key `reserve` of
`opfs-lsm-wal/<name>`, with no saved state read as unknown. The file's size on disk is the truth
for held. A pair with no row changes nothing.

| State | Event | Next | The host |
|---|---|---|---|
| unknown | a settle, with the target 0 | held 0 | removes the file |
| unknown | a settle | held | reads the file's size, and writes the file when it differs from the target |
| unknown | a refused write | offered | removes the file and posts the offer; the write runs again |
| held `b` | a settle, with `b` under the target | held | writes the file |
| held `b` over 0 | a settle, with the target 0 | held 0 | removes the file |
| held `b` over 0 | a refused write | offered | removes the file and posts the offer; the write runs again |
| held 0 | a refused write, or a fill the browser refuses | offered | posts the offer |
| offered | `full-pull` with an `id` it has not offered for | offered | posts the offer again |
| offered | `full-done` | answered at the WAL head `s` | flushes now if the head moved since the offer, or `ingestedThrough` is under `s` |
| answered at `s` | a settle with `ingestedThrough` at least `s` | held | writes the file; if the browser refuses, offered, and it posts the offer |
| any | a host starts a session | unknown | |

A fill the browser refuses leaves the file as it was, so a held file that is too small stays. An
offered database gets no fill, and no second offer from a settle: the handlers still need the room. An answer
counts only once a flush holds what the handlers wrote, or `dangerousDestroy` dropped it. An answer
with no new write over a fully ingested WAL starts no flush, so the host asks the handlers again
at most once per settle, and never in a loop.

**Refused write.** A write of a flush or a compaction that fails with `QuotaExceededError` runs
once more when the state is then released, by this host or another. Any other refused write fails with
`StorageFullError`: the acked writes stay in the WAL, and the host flushes again after another
1 MiB of writes or the next `openDb`.

**Refused append.** A WAL group that aborts with `QuotaExceededError` calls `makeRoom` on the
host, which handles it as a refused write, then opens a new IndexedDB connection and adds the
same records once more. Groups refused together share one `makeRoom` and keep the order they
were issued in. An `update` whose transaction follows a refused group aborts it before `body`
runs, and starts another once that group has landed or failed. An `update` refused in a transaction
of its own runs its `body` again. A second refusal fails every write of the group with
`StorageFullError`, whose `cause` is the browser's error. The connection is replaced after every
such abort, and no write transaction starts while it is: a connection that saw one can refuse
every later write.

**Offer.** The host posts `{ kind: "full", full: { bytes, need } }` on the layers channel: `bytes`
is the sum of the run file bytes of the recorded manifest, and `need` is the target. The
three messages of the protocol, `full`, `full-pull` and `full-done`, are posted once each. If the channel loses one, offers stop until another handle
takes the lock or a host starts a session.

**Answer.** A handle with an `onStorageFull` handler asks for the Web Lock `opfs-lsm-full/<name>`
and keeps it while it has one. On the grant it posts `full-pull` with a random `id`, for an offer
posted while another handle held the lock. Every host hears it, and only the first to move the state
posts the offer. Only the holder answers: it calls in turn the handlers it had when the offer came
and still has, then posts
`full-done`, whether they resolved or threw, and also after its handlers let go of the lock
mid-answer. A holder that closes mid-answer calls no more handlers and posts `full-done` as it
closes. One whose tab goes away posts nothing, and the next holder pulls the offer. A handle with no handler asks for the
lock shared with `ifAvailable` on each offer. Granted, no handle has a handler: it warns once and
posts `full-done`, so the file comes back when space frees elsewhere.

## Several hosts

Several hosts serve one database where the page has no SharedWorker or OPFS no `createWritable()`, one per handle, and where
two builds run SharedWorkers whose URLs differ. They share the reserve this way:

- **State.** A host reads and moves the saved state only in the exclusive section, under the Web
  Lock `opfs-lsm-ingest/<name>`, so the state and the file have one writer at a time. It saves the
  state after the file work, which frees the room that the save needs on a full origin. It posts an
  offer before the save. A host that ends between the two leaves the state behind the file, and
  the next refused write releases and offers again. An event that leaves the saved state as it is
  takes no lock, except a refused write and `full-done`, which can arrive before the offer's state
  is saved.
- **Target.** While a tab of it has the database open, a host holds the Web Lock
  `opfs-lsm-reserve/<name>/<bytes>` shared for each size over 0 that its tabs asked for. In
  the exclusive section, when its first tab opens and each time it moves the state, it adds the
  largest to the sizes saved under the `meta` key `reserveAsks`. It drops a saved size whose lock
  it gets with `ifAvailable`, since no host alive holds it. The target is the largest size left.
  No host lists the locks with `locks.query()`: in Chrome that evicts every page in the
  back/forward cache that holds a lock.
- **Session.** While a tab of it has the database open, a host holds the Web Lock
  `opfs-lsm-watch/<name>` shared. A host probes it in the exclusive section when its first tab opens
  the database. When no other host holds it or asks for it,
  the host starts a session: it sets the saved state to unknown, since the hosts of an earlier
  session may have left the file and the state apart. Of hosts that start at once, one finds the
  lock free.
- **A crashed tab.** No browser tells a SharedWorker that a tab of it crashed, so its host counts
  that tab as open, and holds both locks for it, until the worker ends. The tab's size
  stays in the target meanwhile. A dedicated Worker ends with its tab.
