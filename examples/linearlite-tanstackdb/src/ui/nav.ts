import { useNavigate, useRouter, useSearch } from "@tanstack/solid-router";
import { createMemo, onSettled, type Accessor } from "solid-js";
import type { IssueFilter } from "../model/filter.ts";

/** The filter of the URL's search. It is one object until the search changes. */
export function useIssueFilter(): Accessor<IssueFilter> {
  const search = useSearch({ from: "/_app" });
  return createMemo(
    () => {
      const { status, priority, q, sort, dir } = search();
      return { status, priority, q, sort, dir };
    },
    { equals: (a, b) => JSON.stringify(a) === JSON.stringify(b) },
  );
}

/** `stripSearchParams` makes `prev` partial while the route's search type wants every key, so the patch is cast once here. */
const patchSearch = (patch: object) => ((prev: object) => ({ ...prev, ...patch })) as never;

export const keepSearch = ((prev: object) => prev) as never;

export function useSetFilter() {
  const navigate = useNavigate();
  return (patch: Partial<IssueFilter>, replace = false) => void navigate({ to: ".", search: patchSearch(patch), replace });
}

let modalPushed = false;

export function useCreateModal() {
  const navigate = useNavigate();
  const router = useRouter();
  return {
    open() {
      modalPushed = true;
      void navigate({ to: ".", search: patchSearch({ new: 1 }) });
    },
    close() {
      if (modalPushed && router.history.canGoBack()) router.history.back();
      else void navigate({ to: ".", search: patchSearch({ new: undefined }), replace: true });
      modalPushed = false;
    },
  };
}

export function useGoBack() {
  const router = useRouter();
  const navigate = useNavigate();
  return () => {
    if (router.history.canGoBack()) router.history.back();
    else void navigate({ to: "/", search: keepSearch });
  };
}

export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

/** Calls `handler` on every key press of the page, until the component that asks is removed. */
export function useKeys(handler: (e: KeyboardEvent) => void) {
  onSettled(() => {
    addEventListener("keydown", handler);
    return () => removeEventListener("keydown", handler);
  });
}
