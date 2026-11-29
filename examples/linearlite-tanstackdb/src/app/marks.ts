import { createEffect, createRenderEffect, type Accessor } from "solid-js";
import type { IssueFilter } from "../model/filter.ts";

/** What the list reports as it asks for and draws rows. The docs demo watches it to time a filter. */
export type ListWatcher = {
  asked(key: string): void;
  shown(filter: IssueFilter, key: string): void;
};

let watcher: ListWatcher | undefined;

export function watchList(next: ListWatcher): void {
  watcher = next;
}

/** `key` names the filter. `drawn` is whether the list has rows to draw under it. */
export function useListMarks(filter: Accessor<IssueFilter>, key: Accessor<string>, drawn: Accessor<boolean>): void {
  createRenderEffect(key, (key) => watcher?.asked(key));
  createEffect(
    () => [key(), drawn()] as const,
    ([key, drawn]) => {
      if (drawn) watcher?.shown(filter(), key);
    },
  );
}
