import { Outlet, useLocation } from "@tanstack/solid-router";
import { createSignal, onSettled, Show } from "solid-js";
import { usePressure } from "../app/hooks.ts";
import { model } from "../app/open.ts";
import { CreateModal } from "./create.tsx";
import { Check } from "./icons.tsx";
import { isTyping, useCreateModal, useGoBack, useIssueFilter, useKeys } from "./nav.ts";
import { Sidebar } from "./sidebar.tsx";

export function Shell(props: { creating: boolean }) {
  const filter = useIssueFilter();
  const modal = useCreateModal();
  const goBack = useGoBack();
  const onIssue = useLocation({ select: (l) => l.pathname.startsWith("/issue/") });

  useKeys((e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const typing = isTyping(e.target);
    if (e.key === "Escape") {
      if (document.querySelector("[role=menu]")) return;
      if (props.creating) modal.close();
      else if (typing) (e.target as HTMLElement).blur();
      else if (onIssue()) goBack();
    } else if (typing || props.creating) {
      return;
    } else if (e.key === "c") {
      e.preventDefault();
      modal.open();
    } else if (e.key === "/") {
      const search = document.getElementById("search");
      if (search) {
        e.preventDefault();
        search.focus();
      }
    }
  });

  return (
    <div class="app">
      <Sidebar onNew={modal.open} />
      <main class="main">
        <Outlet />
      </main>
      <StorageAlert />
      <Show when={props.creating}>
        <CreateModal filter={filter()} onClose={modal.close} />
      </Show>
    </div>
  );
}

/** Shown in every tab while storage pressure waits for a yes. The sync leader removes the cache and takes it down. */
function StorageAlert() {
  const pressure = usePressure();
  return (
    <Show when={pressure().pending}>
      <StorageDialog unsent={pressure().unsent} />
    </Show>
  );
}

/** The button stays live after a click: a confirmation sent while no tab led the sync is lost, and a second one is harmless. */
function StorageDialog(props: { unsent: number }) {
  const [confirmed, setConfirmed] = createSignal(false);
  let confirm!: HTMLButtonElement;
  onSettled(() => confirm.focus());
  return (
    <div class="backdrop">
      <div class="modal storage" role="alertdialog" aria-labelledby="storage-title" aria-describedby="storage-text">
        <header>
          <span class="storage-badge" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 18 18" fill="none">
              <ellipse cx="9" cy="4.5" rx="6" ry="2.5" stroke="currentColor" stroke-width="1.4" />
              <path d="M3 4.5v9c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5v-9M3 9c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5" stroke="currentColor" stroke-width="1.4" />
            </svg>
          </span>
          <div>
            <h2 id="storage-title">Storage is almost full</h2>
            <p>LinearLite needs to free space on this device.</p>
          </div>
        </header>
        <ul id="storage-text">
          <li>
            <Check /> Cached descriptions and comments are removed
          </li>
          <li>
            <Check /> They load again when you open an issue
          </li>
          <li>
            <Check /> Nothing is lost on the server
          </li>
        </ul>
        <Show when={props.unsent > 0}>
          <p class="storage-note">
            <strong>{props.unsent === 1 ? "1 unsent edit is sent first." : `${props.unsent} unsent edits are sent first.`}</strong> Removal starts once{" "}
            {props.unsent === 1 ? "it is" : "they are"} saved.
          </p>
        </Show>
        <button
          ref={(el) => (confirm = el)}
          class="btn primary"
          onClick={() => {
            setConfirmed(true);
            void model().sync.confirmEviction();
          }}
        >
          {!confirmed() ? "Remove cached data" : props.unsent > 0 ? "Waiting for unsent edits…" : "Removing…"}
        </button>
      </div>
    </div>
  );
}
