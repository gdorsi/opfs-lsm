import { Link } from "@tanstack/solid-router";
import { createMemo, Show } from "solid-js";
import { keepSearch } from "./nav.ts";
import { useSyncStatus } from "../app/hooks.ts";
import type { SyncStatus } from "../model/sync.ts";

export function Sidebar(props: { onNew(): void }) {
  return (
    <aside class="sidebar">
      <div class="brand">
        <span class="brand-mark">L</span>LinearLite
      </div>
      <button class="new-btn" onClick={() => props.onNew()}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M7 2v10M2 7h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
        </svg>
        New issue <kbd>C</kbd>
      </button>
      <Link to="/" search={keepSearch} class="nav" activeProps={{ class: "active" }} activeOptions={{ exact: true }}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M2 3.5h10M2 7h10M2 10.5h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
        </svg>
        All issues
      </Link>
      <Link to="/board" search={keepSearch} class="nav" activeProps={{ class: "active" }}>
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <rect x="2" y="2.5" width="3.2" height="9" rx="1" stroke="currentColor" stroke-width="1.4" />
          <rect x="8.8" y="2.5" width="3.2" height="6" rx="1" stroke="currentColor" stroke-width="1.4" />
        </svg>
        Board
      </Link>
      <div class="spacer" />
      <SyncFooter />
    </aside>
  );
}

const NAMES = { issues: "issues", bodies: "descriptions", comments: "comments" } as const;
const n = (x: number) => x.toLocaleString("en-US");

function SyncFooter() {
  const status = useSyncStatus();
  const view = createMemo(() => describe(status()));
  return (
    <Show when={view()} fallback={<div class="sync" />}>
      {(shown) => (
        <div class={["sync", { "sync-offline": status().kind === "offline", "sync-live": status().kind === "syncing" }]} id="sync" role="status">
          <b>{shown().text}</b>
          <Show when={shown().detail}>{(detail) => <span class="mono">{detail()}</span>}</Show>
          <Show when={shown().progress !== undefined}>
            <div class="bar">
              <i style={{ width: `${Math.min(100, shown().progress! * 100)}%` }} />
            </div>
          </Show>
        </div>
      )}
    </Show>
  );
}

function describe(status: SyncStatus): { text: string; detail?: string; progress?: number } | undefined {
  const unsynced = status.unsynced > 0 ? ` · ${n(status.unsynced)} unsynced` : "";
  switch (status.kind) {
    case "starting":
      return status.unsynced > 0 ? { text: `Connecting${unsynced}` } : undefined;
    case "offline":
      return { text: `Offline${unsynced}` };
    case "syncing":
      return { text: `Syncing ${NAMES[status.stream]}`, detail: `${n(status.cursor)} / ${n(status.head)}${unsynced}`, progress: status.head > 0 ? status.cursor / status.head : 0 };
    case "idle":
      return status.unsynced > 0 ? { text: `${n(status.unsynced)} unsynced` } : undefined;
  }
}
