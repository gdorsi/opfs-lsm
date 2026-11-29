import { useLayoutEffect } from "react";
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
export function useListMarks(filter: IssueFilter, key: string, drawn: boolean): void {
  watcher?.asked(key);
  useLayoutEffect(() => {
    if (drawn) watcher?.shown(filter, key);
  }, [key, drawn]);
}
