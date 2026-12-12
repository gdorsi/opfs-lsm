import { createMemo, createSignal, For, Loading, onSettled, Show } from "solid-js";
import type { App } from "./app.ts";
import { shortDate, shortId } from "./issues.tsx";
import { live } from "./live.ts";
import { CodeLabel, codeItems, codeName, MenuButton } from "./menu.tsx";
import type { Detail as Details, Issue } from "./model.ts";

const full = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" });

/** The page of the issue `id`, which follows every write to it. An issue deleted meanwhile has no page. */
export function IssuePage(props: { app: App; id: string }) {
  const issue = live(() => props.app.issue(props.id));
  const detail = createMemo(() => props.app.detail(props.id));
  return <Show when={issue()}>{(issue) => <Detail app={props.app} issue={issue()} detail={detail()} />}</Show>;
}

/** Its title, status and priority are each saved as one write. The description and the comments come once they are read. */
function Detail(props: { app: App; issue: Issue; detail: Details | undefined }) {
  let title: HTMLInputElement | undefined;
  // A write from elsewhere shows at once, unless the title is being edited.
  const [draft, setDraft] = createSignal<string>((editing) => (editing !== undefined && document.activeElement === title ? editing : props.issue.title));

  // Removing the page blurs a focused title after its issue is gone, and that blur saves nothing.
  let open = true;
  let back!: HTMLButtonElement;
  // Opened from a row that has the focus, as from the keyboard, the page takes the focus and gives it back on close.
  onSettled(() => {
    const focused = document.activeElement;
    const row = focused instanceof HTMLElement && focused.closest(".row") ? focused : undefined;
    if (row) back.focus({ preventScroll: true });
    return () => {
      open = false;
      if (row) queueMicrotask(() => row.focus({ preventScroll: true }));
    };
  });

  const save = () => {
    if (!open) return;
    const next = draft().trim();
    if (next === "") setDraft(props.issue.title);
    else if (next !== props.issue.title) props.app.edit(props.issue.id, { title: next });
  };
  const pick = (field: "status" | "priority") =>
    codeItems(field, (c) => props.issue[field] === c, (c) => props.app.edit(props.issue.id, { [field]: c }));

  return (
    <div class="detail">
      <div class="detail-grid">
        <div>
          <div class="crumbs">
            <button ref={(el) => (back = el)} class="btn" id="back" onClick={() => props.app.close()}>
              ← Issues
            </button>
            <span class="mono" id="issue-id">
              {shortId(props.issue.id)}
            </span>
          </div>
          <input
            ref={(el) => (title = el)}
            class="field-title"
            aria-label="Title"
            autocomplete="off"
            value={draft()}
            onInput={(e) => setDraft(e.currentTarget.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
          />
          <Loading>
            <p class="field-desc">{props.detail?.description}</p>
            <Show when={props.detail && props.detail.comments.length > 0}>
              <h3 class="section-h">Comments</h3>
            </Show>
            <div id="comments">
              <For each={props.detail?.comments}>
                {(c) => (
                  <div class="comment">
                    <span class="avatar">{c.username.slice(0, 1)}</span>
                    <div class="comment-body">
                      <div class="comment-meta">
                        <b>{c.username}</b>
                        <span>{shortDate(c.created)}</span>
                      </div>
                      <div class="comment-text">{c.body}</div>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </Loading>
        </div>
        <aside class="props">
          <div class="prop">
            <span>Status</span>
            <MenuButton class="menu-btn" title="Status" label={codeName("status", props.issue.status)} items={pick("status")}>
              <CodeLabel field="status" code={props.issue.status} />
            </MenuButton>
          </div>
          <div class="prop">
            <span>Priority</span>
            <MenuButton class="menu-btn" title="Priority" label={codeName("priority", props.issue.priority)} items={pick("priority")}>
              <CodeLabel field="priority" code={props.issue.priority} />
            </MenuButton>
          </div>
          <div class="prop">
            <span>Assignee</span>
            <span id="assignee">{props.issue.username}</span>
          </div>
          <div class="prop">
            <span>Created</span>
            <span id="created">{full.format(props.issue.created)}</span>
          </div>
          <div class="prop">
            <span>Modified</span>
            <span id="modified">{full.format(props.issue.modified)}</span>
          </div>
        </aside>
      </div>
    </div>
  );
}
