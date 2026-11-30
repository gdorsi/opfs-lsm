import { useNavigate } from "@tanstack/solid-router";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { IssueFilter } from "../model/filter.ts";
import { useBoardColumn, usePreloadDetails, useStatusCounts } from "../app/hooks.ts";
import { model } from "../app/open.ts";
import { STATUS_LABELS, type Issue, type StatusCode } from "../domain/model.ts";
import { shortId } from "./format.ts";
import { PriorityIcon, StatusIcon } from "./icons.tsx";
import { keepSearch, useIssueFilter } from "./nav.ts";
import { Toolbar } from "./toolbar.tsx";

const COLUMNS = [0, 1, 2, 3, 4] as const;
const NEAR_BOTTOM = 400;

export function BoardScreen() {
  const filter = useIssueFilter();
  const counts = useStatusCounts(filter);
  const [dragging, setDragging] = createSignal<string | null>(null);
  return (
    <>
      <Toolbar title="Board" count={counts()?.reduce((a, b) => a + b, 0)} filter={filter()} />
      <div class="board">
        <For each={COLUMNS}>
          {(status) => <Column status={status} count={counts()?.[status]} filter={filter} dragging={dragging()} setDragging={setDragging} />}
        </For>
      </div>
    </>
  );
}

interface ColumnProps {
  readonly status: StatusCode;
  readonly count: number | undefined;
  readonly filter: () => IssueFilter;
  readonly dragging: string | null;
  setDragging(id: string | null): void;
}

function Column(props: ColumnProps) {
  const navigate = useNavigate();
  const column = useBoardColumn(props.status, props.filter);
  usePreloadDetails(() => column.rows.map((r) => r.id));
  let body!: HTMLDivElement;
  const [at, setAt] = createSignal<number | null>(null);

  const others = createMemo(() => column.rows.filter((r) => r.id !== props.dragging));
  /** The card the drop line sits above: the one at the drop place among the cards that are not dragged. */
  const lineAbove = () => (at() === null ? undefined : others()[at()!]?.id);

  const indexAt = (e: DragEvent) => {
    const cards = [...body.querySelectorAll<HTMLElement>("[data-card]")].filter((c) => c.dataset.card !== props.dragging);
    const i = cards.findIndex((c) => {
      const r = c.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2;
    });
    return i === -1 ? cards.length : i;
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    const id = e.dataTransfer?.getData("text/plain") || props.dragging;
    const index = indexAt(e);
    setAt(null);
    props.setDragging(null);
    if (id) void model().commands.moveIssue(id, props.status, others()[index - 1]?.kanbanorder ?? null, others()[index]?.kanbanorder ?? null);
  };

  return (
    <section
      class={["col", { over: at() !== null }]}
      data-status={props.status}
      onDragOver={(e) => {
        if (!props.dragging) return;
        e.preventDefault();
        e.dataTransfer!.dropEffect = "move";
        setAt(indexAt(e));
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setAt(null);
      }}
      onDrop={onDrop}
    >
      <header class="col-head">
        <StatusIcon status={props.status} />
        {STATUS_LABELS[props.status]}
        <span class="count mono" data-count>
          {props.count?.toLocaleString()}
        </span>
      </header>
      <div
        ref={(el) => (body = el)}
        class="cards"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (column.hasMore && el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM) column.showMore();
        }}
      >
        <Show when={props.count === 0}>
          <div class="col-empty">No issues</div>
        </Show>
        <For each={column.rows}>
          {(issue) => (
            <div>
              <Show when={lineAbove() === issue.id}>
                <div class="drop-line" data-drop />
              </Show>
              <Card
                issue={issue}
                dragging={issue.id === props.dragging}
                onOpen={() => void navigate({ to: "/issue/$id", params: { id: issue.id }, search: keepSearch })}
                setDragging={props.setDragging}
              />
            </div>
          )}
        </For>
        <Show when={at() !== null && at()! >= others().length}>
          <div class="drop-line" data-drop />
        </Show>
      </div>
    </section>
  );
}

function Card(props: { issue: Issue; dragging: boolean; onOpen(): void; setDragging(id: string | null): void }) {
  return (
    <article
      class={["card", { dragging: props.dragging }]}
      data-card={props.issue.id}
      draggable="true"
      onClick={() => props.onOpen()}
      onDragStart={(e) => {
        e.dataTransfer!.setData("text/plain", props.issue.id);
        e.dataTransfer!.effectAllowed = "move";
        props.setDragging(props.issue.id);
      }}
      onDragEnd={() => props.setDragging(null)}
    >
      <div class="card-top">
        <PriorityIcon priority={props.issue.priority} />
        <span>{shortId(props.issue.id)}</span>
        <Show when={props.issue.dirty}>
          <span class="dot" title="Not synced yet" data-dirty />
        </Show>
      </div>
      <div class="card-title">{props.issue.title}</div>
    </article>
  );
}
