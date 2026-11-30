import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { useIssue, useIssueThread } from "../app/hooks.ts";
import { model } from "../app/open.ts";
import type { Comment, Issue } from "../domain/model.ts";
import type { Thread } from "../model/thread.ts";
import { useAutosize } from "./autosize.ts";
import { formatDateTime, initial, shortId } from "./format.ts";
import { PriorityPicker, StatusPicker } from "./pickers.tsx";
import { useGoBack } from "./nav.ts";

const DESCRIPTION_DEBOUNCE_MS = 500;

export function DetailScreen(props: { id: string }) {
  const row = useIssue(() => props.id);
  const issue = () => (row()?.deleted ? undefined : row());
  const goBack = useGoBack();
  const [gone, setGone] = createSignal(false);
  return (
    <Show when={!gone()}>
      <Show when={issue()} fallback={<NotFound id={props.id} onBack={goBack} />}>
        {(issue) => (
          <Detail
            issue={issue()}
            onBack={goBack}
            onDeleted={() => {
              setGone(true);
              goBack();
            }}
          />
        )}
      </Show>
    </Show>
  );
}

function NotFound(props: { id: string; onBack(): void }) {
  return (
    <div class="not-found" id="not-found">
      <div>
        <h2>Issue not found</h2>
        <p>
          There is no issue <span class="mono">{props.id.slice(0, 8)}</span> in this replica. It may have been deleted, or not synced yet.
        </p>
        <button class="btn" onClick={() => props.onBack()}>
          Back to issues
        </button>
      </div>
    </div>
  );
}

function Detail(props: { issue: Issue; onBack(): void; onDeleted(): void }) {
  const [confirming, setConfirming] = createSignal(false);
  const thread = useIssueThread(() => props.issue.id);
  return (
    <>
      <div class="topbar">
        <div class="crumbs">
          <button class="btn" onClick={() => props.onBack()} title="Back (Esc)">
            {"←"} Issues
          </button>
          <span class="mono">{shortId(props.issue.id)}</span>
        </div>
        <span class="spacer" style="flex: 1" />
        <Show
          when={confirming()}
          fallback={
            <button class="btn danger" id="delete" onClick={() => setConfirming(true)}>
              Delete
            </button>
          }
        >
          <span class="confirm">
            Delete this issue?
            <button class="btn" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button class="btn danger" id="confirm-delete" onClick={() => void model().commands.deleteIssue(props.issue.id).then(props.onDeleted)}>
              Delete
            </button>
          </span>
        </Show>
      </div>
      <div class="detail">
        <div class="detail-grid">
          <div>
            <TitleField issue={props.issue} />
            <Description id={props.issue.id} thread={thread()} />
            <Comments issueId={props.issue.id} thread={thread()} />
          </div>
          <Properties issue={props.issue} />
        </div>
      </div>
    </>
  );
}

function TitleField(props: { issue: Issue }) {
  let field!: HTMLInputElement;
  // A change from elsewhere shows at once, unless the title is being edited. The title is read on every run, so a
  // change that lands while the field has focus keeps it tracked.
  const [draft, setDraft] = createSignal<string>((editing) => {
    const saved = props.issue.title;
    return editing !== undefined && document.activeElement === field ? editing : saved;
  });
  const commit = () => {
    const title = draft().trim();
    if (title === "") setDraft(props.issue.title);
    else if (title !== props.issue.title) void model().commands.setTitle(props.issue.id, title);
  };
  return (
    <input
      ref={(el) => (field = el)}
      class="field-title"
      id="title"
      value={draft()}
      aria-label="Title"
      onInput={(e) => setDraft(e.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") {
          e.stopPropagation();
          setDraft(props.issue.title);
          e.currentTarget.blur();
        }
      }}
    />
  );
}

function Description(props: { id: string; thread: Thread }) {
  return (
    <Show when={props.thread.kind !== "loading"} fallback={<div class="loading">Loading description…</div>}>
      <DescriptionField id={props.id} saved={props.thread.kind === "ready" ? props.thread.body.description : ""} />
    </Show>
  );
}

function DescriptionField(props: { id: string; saved: string }) {
  let field!: HTMLTextAreaElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsaved = false;
  let latest = "";
  // The saved text shows at once, unless there are edits of this tab it has not saved yet. It is read on every run, so
  // a save that lands while the field has focus keeps it tracked.
  const [draft, setDraft] = createSignal<string>((editing) => {
    const saved = props.saved;
    return editing !== undefined && (unsaved || document.activeElement === field) ? editing : saved;
  });
  useAutosize(() => field, draft);

  const flush = () => {
    clearTimeout(timer);
    if (!unsaved) return;
    unsaved = false;
    void model().commands.setDescription(props.id, latest);
  };
  onSettled(() => flush);

  return (
    <textarea
      ref={(el) => (field = el)}
      class="field-desc"
      id="description"
      aria-label="Description"
      placeholder="Add a description…"
      value={draft()}
      onInput={(e) => {
        latest = e.currentTarget.value;
        setDraft(latest);
        unsaved = true;
        clearTimeout(timer);
        timer = setTimeout(flush, DESCRIPTION_DEBOUNCE_MS);
      }}
      onBlur={flush}
      onKeyDown={(e) => {
        if (e.key === "Escape") e.currentTarget.blur();
      }}
    />
  );
}

function Comments(props: { issueId: string; thread: Thread }) {
  const comments = createMemo(() => (props.thread.kind === "loading" ? [] : props.thread.comments));
  return (
    <section>
      <h3 class="section-h">{comments().length === 0 ? "Comments" : `Comments · ${comments().length}`}</h3>
      <Show when={props.thread.kind === "loading"}>
        <div class="loading">Loading comments…</div>
      </Show>
      <div id="comments">
        <For each={comments()}>{(comment) => <CommentItem comment={comment} />}</For>
      </div>
      <Compose issueId={props.issueId} />
    </section>
  );
}

function CommentItem(props: { comment: Comment }) {
  return (
    <div class="comment">
      <span class="avatar">{initial(props.comment.username)}</span>
      <div class="comment-body">
        <div class="comment-meta">
          <b>{props.comment.username}</b>
          <span>{formatDateTime(props.comment.created)}</span>
          <Show when={props.comment.dirty}>
            <span class="dot" title="Not synced yet" data-dirty />
          </Show>
        </div>
        <div class="comment-text">{props.comment.body}</div>
      </div>
    </div>
  );
}

function Compose(props: { issueId: string }) {
  const [text, setText] = createSignal("");
  let field!: HTMLTextAreaElement;
  useAutosize(() => field, text);
  const submit = () => {
    const body = text().trim();
    if (body === "") return;
    setText("");
    void model().commands.addComment(props.issueId, body);
  };
  return (
    <div class="compose">
      <textarea
        ref={(el) => (field = el)}
        id="comment-box"
        aria-label="Add a comment"
        placeholder="Leave a comment…"
        value={text()}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
          else if (e.key === "Escape") e.currentTarget.blur();
        }}
      />
      <button class="btn primary" id="comment-submit" disabled={text().trim() === ""} onClick={submit}>
        Comment
      </button>
    </div>
  );
}

function Properties(props: { issue: Issue }) {
  return (
    <aside class="props">
      <div class="prop">
        Status <StatusPicker variant="field" value={props.issue.status} onPick={(s) => void model().commands.setStatus(props.issue.id, s)} />
      </div>
      <div class="prop">
        Priority <PriorityPicker variant="field" value={props.issue.priority} onPick={(p) => void model().commands.setPriority(props.issue.id, p)} />
      </div>
      <div class="prop">
        Created by{" "}
        <span style="display: inline-flex; gap: 8px; align-items: center">
          <span class="avatar">{initial(props.issue.username)}</span>
          {props.issue.username}
        </span>
      </div>
      <div class="prop">
        Created <span>{formatDateTime(props.issue.created)}</span>
      </div>
      <div class="prop">
        Modified <span>{formatDateTime(props.issue.modified)}</span>
      </div>
      <Show when={props.issue.dirty}>
        <div class="prop">
          Sync{" "}
          <span style="display: inline-flex; gap: 8px; align-items: center" id="unsynced">
            <span class="dot" /> Not synced yet
          </span>
        </div>
      </Show>
    </aside>
  );
}
