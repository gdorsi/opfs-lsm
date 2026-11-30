import { createEffect, createSignal, onSettled, Show, untrack } from "solid-js";
import { SORT_FIELDS, type IssueFilter, type SortField } from "../model/filter.ts";
import { PRIORITY_LABELS, STATUS_LABELS, type PriorityCode, type StatusCode } from "../domain/model.ts";
import { PriorityIcon, StatusIcon } from "./icons.tsx";
import { item, MenuButton, type MenuEntry } from "./menu.tsx";
import { useSetFilter } from "./nav.ts";

const SORT_LABELS: Record<SortField, string> = { modified: "Modified", created: "Created", priority: "Priority", status: "Status", title: "Title" };
const CODES = [0, 1, 2, 3, 4] as const;

const toggle = <T extends number>(list: readonly T[], code: T): T[] => (list.includes(code) ? list.filter((c) => c !== code) : [...list, code].sort());

function summarize(labels: readonly string[], picked: readonly number[], none: string): string {
  if (picked.length === 0) return none;
  return picked.length <= 2 ? picked.map((c) => labels[c]).join(", ") : `${picked.length} selected`;
}

export function Toolbar(props: { title: string; count: number | undefined; filter: IssueFilter }) {
  const setFilter = useSetFilter();
  const active = () => props.filter.status.length > 0 || props.filter.priority.length > 0 || props.filter.q !== "";

  const statusEntries = (): MenuEntry[] =>
    CODES.map((c: StatusCode) =>
      item(STATUS_LABELS[c], () => setFilter({ status: toggle(props.filter.status, c) }), { icon: () => <StatusIcon status={c} />, checked: props.filter.status.includes(c) }),
    );
  const priorityEntries = (): MenuEntry[] =>
    CODES.map((c: PriorityCode) =>
      item(PRIORITY_LABELS[c], () => setFilter({ priority: toggle(props.filter.priority, c) }), { icon: () => <PriorityIcon priority={c} />, checked: props.filter.priority.includes(c) }),
    );
  const sortEntries = (): MenuEntry[] => [
    { kind: "heading", label: "Order by" },
    ...SORT_FIELDS.map((f) => item(SORT_LABELS[f], () => setFilter({ sort: f }), { checked: props.filter.sort === f })),
    { kind: "separator" },
    item("Descending", () => setFilter({ dir: "desc" }), { checked: props.filter.dir === "desc" }),
    item("Ascending", () => setFilter({ dir: "asc" }), { checked: props.filter.dir === "asc" }),
  ];

  return (
    <div class="topbar">
      <span class="title">{props.title}</span>
      <span class="count mono" id="count" aria-live="polite">
        {props.count?.toLocaleString()}
      </span>
      <div class="chips">
        <MenuButton class={["chip", { on: props.filter.status.length > 0 }]} entries={statusEntries()} keepOpen title="Filter by status">
          Status{props.filter.status.length > 0 && `: ${summarize(STATUS_LABELS, props.filter.status, "")}`}
        </MenuButton>
        <MenuButton class={["chip", { on: props.filter.priority.length > 0 }]} entries={priorityEntries()} keepOpen title="Filter by priority">
          Priority{props.filter.priority.length > 0 && `: ${summarize(PRIORITY_LABELS, props.filter.priority, "")}`}
        </MenuButton>
        <Show when={active()}>
          <button class="chip plain" onClick={() => setFilter({ status: [], priority: [], q: "" })}>
            Clear
          </button>
        </Show>
      </div>
      <MenuButton class="chip plain" entries={sortEntries()} title="Sort">
        {SORT_LABELS[props.filter.sort]} {props.filter.dir === "desc" ? "↓" : "↑"}
      </MenuButton>
      <SearchBox q={props.filter.q} />
    </div>
  );
}

const DEBOUNCE_MS = 80;

function SearchBox(props: { q: string }) {
  const setFilter = useSetFilter();
  // The text starts as the search of the URL; later changes of it reach `text` through the effect below.
  let sent = untrack(() => props.q);
  const [text, setText] = createSignal(sent);
  let timer: ReturnType<typeof setTimeout> | undefined;

  // A search that changes from elsewhere, such as Clear, replaces the text.
  createEffect(
    () => props.q,
    (q) => {
      if (q === sent) return;
      sent = q;
      setText(q);
    },
  );
  onSettled(() => () => clearTimeout(timer));

  return (
    <div class="search">
      <input
        id="search"
        type="search"
        placeholder="Search titles"
        value={text()}
        onInput={(e) => {
          const next = e.currentTarget.value;
          setText(next);
          clearTimeout(timer);
          timer = setTimeout(() => {
            sent = next;
            setFilter({ q: next }, true);
          }, DEBOUNCE_MS);
        }}
      />
      <Show when={text() === ""}>
        <kbd>/</kbd>
      </Show>
    </div>
  );
}
