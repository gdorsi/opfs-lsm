import { createMemo, from, type Accessor } from "solid-js";

/** What `watch` and `watchCount` of a docstore query take: a subscription that hands over each new result. */
export type Watch<T> = (next: (value: T) => void, error: (err: unknown) => void) => () => void;

/**
 * The latest result of the watch `source` returns, as an accessor. `source` may read signals: when one changes, the
 * accessor moves to the new watch and keeps the last result until the new one arrives. Until the first result it is
 * pending, as an async memo is, so read it under `<Loading>`. The error that ends a watch is thrown by the accessor.
 */
export const live = <T>(source: () => Watch<T>): Accessor<T> => createMemo(() => from(source()));
