import { useNavigate } from "@tanstack/solid-router";
import { createEffect, createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import type { IssueFilter } from "../model/filter.ts";
import { useIssueList, usePreloadDetails } from "../app/hooks.ts";
import { useListMarks } from "../app/marks.ts";
import { LIST_WINDOW } from "../model/list.ts";
import { model } from "../app/open.ts";
import type { Issue } from "../domain/model.ts";
import { formatDate, initial, shortId } from "./format.ts";
import { isTyping, keepSearch, useCreateModal, useIssueFilter, useKeys, useSetFilter } from "./nav.ts";
import { PriorityPicker, StatusPicker } from "./pickers.tsx";
import { Toolbar } from "./toolbar.tsx";

const ROW = 40;
const OVERSCAN = 12;
const LEAD = 30;

/**
 * Scroll offset per filter, so Back from an issue lands where the user left. The router's own scroll restoration is
 * off: it puts a stale offset onto the fresh scroller of a new filter.
 */
const scrolled = new Map<string, number>();

export function ListScreen() {
  const filter = useIssueFilter();
  const view = useIssueList(filter);
  const filterKey = createMemo(() => JSON.stringify(filter()));
  useListMarks(filter, filterKey, () => view.rows.length > 0);
  const total = () => view.total ?? (view.rows.length > 0 ? view.offset + view.rows.length : undefined);
  return (
    <>
      <Toolbar title="All issues" count={view.total} filter={filter()} />
      <Switch>
        <Match when={total() === 0}>
          <ListEmpty filter={filter()} />
        </Match>
        <Match when={total() !== undefined}>
          <Show when={filterKey()} keyed>
            {(key) => <VirtualList filterKey={key} view={view} total={total()!} />}
          </Show>
        </Match>
      </Switch>
    </>
  );
}

function ListEmpty(props: { filter: IssueFilter }) {
  const setFilter = useSetFilter();
  const { open } = useCreateModal();
  const filtered = () => props.filter.status.length > 0 || props.filter.priority.length > 0 || props.filter.q !== "";
  return (
    <div class="empty">
      <div>
        <Show
          when={filtered()}
          fallback={
            <>
              <h2>No issues yet</h2>
              <p>Create one, or wait for the first sync to bring them in.</p>
              <button class="btn primary" onClick={open}>
                New issue
              </button>
            </>
          }
        >
          <h2>No issues match</h2>
          <p>Nothing fits these filters.</p>
          <button class="btn" onClick={() => setFilter({ status: [], priority: [], q: "" })}>
            Clear filters
          </button>
        </Show>
      </div>
    </div>
  );
}

interface ListProps {
  readonly filterKey: string;
  readonly view: ReturnType<typeof useIssueList>;
  readonly total: number;
}

/** Draws the rows in view, plus a few more each way. The rows are all `ROW` high, so where a row sits follows from its index. */
function VirtualList(props: ListProps) {
  const navigate = useNavigate();
  let scroller!: HTMLDivElement;
  // The screen's height until the scroller is measured, so a list draws its first rows with the first render.
  const [scrollTop, setScrollTop] = createSignal(scrolled.get(props.filterKey) ?? 0);
  const [height, setHeight] = createSignal(innerHeight);
  const [focus, setFocus] = createSignal<number | null>(null);

  const first = createMemo(() => Math.max(0, Math.floor(scrollTop() / ROW) - OVERSCAN));
  const last = createMemo(() => Math.min(props.total, Math.ceil((scrollTop() + height()) / ROW) + OVERSCAN) - 1);
  const indexes = createMemo(() => Array.from({ length: Math.max(0, last() - first() + 1) }, (_, i) => first() + i));
  const issueAt = (index: number): Issue | undefined => (index >= props.view.offset ? props.view.rows[index - props.view.offset] : undefined);
  usePreloadDetails(() => indexes().flatMap((index) => issueAt(index)?.id ?? []));

  onSettled(() => {
    scroller.scrollTop = scrolled.get(props.filterKey) ?? 0;
    const measure = new ResizeObserver(() => setHeight(scroller.clientHeight));
    measure.observe(scroller);
    return () => measure.disconnect();
  });

  createEffect(
    () => [first(), last(), props.view.offset, props.view.rows.length] as const,
    ([first, last, offset, length]) => {
      const loaded = first >= offset && last < offset + length;
      if (!loaded) props.view.setRange(Math.max(0, first - LEAD), Math.max(0, first - LEAD) + LIST_WINDOW);
    },
  );

  const open = (issue: Issue) => void navigate({ to: "/issue/$id", params: { id: issue.id }, search: keepSearch });

  /** Scrolls the least that brings row `index` into view. */
  const reveal = (index: number) => {
    const top = index * ROW;
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + ROW > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = top + ROW - scroller.clientHeight;
  };

  useKeys((e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
    if (e.key === "j" || e.key === "k") {
      e.preventDefault();
      const from = focus() ?? first() - (e.key === "j" ? 1 : -1);
      const next = Math.max(0, Math.min(props.total - 1, from + (e.key === "j" ? 1 : -1)));
      setFocus(next);
      reveal(next);
    } else if (e.key === "Enter" && focus() !== null && !(e.target as HTMLElement).closest("button, a, [role=menu]")) {
      const issue = issueAt(focus()!);
      if (issue) open(issue);
    }
  });

  return (
    <div
      ref={(el) => (scroller = el)}
      class="scroller"
      id="scroller"
      onScroll={(e) => {
        scrolled.set(props.filterKey, e.currentTarget.scrollTop);
        setScrollTop(e.currentTarget.scrollTop);
      }}
    >
      <div class="rows" style={{ height: `${props.total * ROW}px` }}>
        <For each={indexes()}>
          {(index) => (
            <Show when={issueAt(index)} fallback={<SkeletonRow index={index} />}>
              {(issue) => <Row issue={issue()} index={index} focused={index === focus()} onOpen={open} />}
            </Show>
          )}
        </For>
      </div>
    </div>
  );
}

function Row(props: { issue: Issue; index: number; focused: boolean; onOpen(i: Issue): void }) {
  return (
    <div
      class={["row", { focus: props.focused }]}
      style={{ transform: `translateY(${props.index * ROW}px)` }}
      data-index={props.index}
      data-id={props.issue.id}
      data-status={props.issue.status}
      data-priority={props.issue.priority}
      id={`issue-${props.issue.id}`}
      onClick={() => props.onOpen(props.issue)}
    >
      <PriorityPicker variant="icon" value={props.issue.priority} onPick={(p) => void model().commands.setPriority(props.issue.id, p)} />
      <span class="id">{shortId(props.issue.id)}</span>
      <StatusPicker variant="icon" value={props.issue.status} onPick={(s) => void model().commands.setStatus(props.issue.id, s)} />
      <span class="name">{props.issue.title}</span>
      <Show when={props.issue.dirty} fallback={<span class="dot-slot" />}>
        <span class="dot" title="Not synced yet" data-dirty />
      </Show>
      <span class="avatar" title={props.issue.username}>
        {initial(props.issue.username)}
      </span>
      <span class="date">{formatDate(props.issue.modified)}</span>
    </div>
  );
}

function SkeletonRow(props: { index: number }) {
  const width = 30 + ((props.index * 37) % 40);
  return (
    <div class="skel" style={{ transform: `translateY(${props.index * ROW}px)` }} data-skeleton data-index={props.index}>
      <i style={{ width: "24px" }} />
      <i style={{ width: "52px" }} />
      <i style={{ width: "14px" }} />
      <i style={{ width: `${width}%` }} />
    </div>
  );
}
