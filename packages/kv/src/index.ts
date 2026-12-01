export {
  openDb,
  destroyDb,
  prefixBound,
  type OpenOptions,
  type Db,
  type BatchTx,
  type UpdateTx,
  type KeyBounds,
  type DeleteRangeOptions,
  type Range,
} from "./db.js";
export { preloadEngine } from "./store/engine.js";
export type { Entry } from "./store/cursor.js";
export type { Decode } from "./store/read.js";
export type { ViewSnapshot } from "./view.js";
export type { StorageFull } from "./host/protocol.js";
export type { ChangeEvent, ChangeListener, ChangeKind, ChangeOp } from "./changes.js";
export {
  OpfsLsmError,
  ConstraintError,
  CommitError,
  ClosedError,
  CorruptDatabaseError,
  StorageUnavailableError,
  StorageFullError,
} from "./errors.js";
