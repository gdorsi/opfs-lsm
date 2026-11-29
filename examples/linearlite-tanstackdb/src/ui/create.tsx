import { createSignal, onSettled } from "solid-js";
import { model } from "../app/open.ts";
import type { IssueFilter } from "../model/filter.ts";
import type { PriorityCode, StatusCode } from "../domain/model.ts";
import { useAutosize } from "./autosize.ts";
import { PriorityPicker, StatusPicker } from "./pickers.tsx";

export function CreateModal(props: { filter: IssueFilter; onClose(): void }) {
  const [title, setTitle] = createSignal("");
  const [description, setDescription] = createSignal("");
  // A new issue starts with the status and priority the list is filtered to, and the picks replace them.
  const [status, setStatus] = createSignal<StatusCode>(() => props.filter.status[0] ?? 0);
  const [priority, setPriority] = createSignal<PriorityCode>(() => props.filter.priority[0] ?? 4);
  let titleField!: HTMLInputElement;
  let descriptionField!: HTMLTextAreaElement;
  useAutosize(() => descriptionField, description);
  onSettled(() => titleField.focus());

  const ready = () => title().trim() !== "";
  const submit = () => {
    if (!ready()) return;
    void model().commands.createIssue({ title: title().trim(), description: description(), status: status(), priority: priority() });
    props.onClose();
  };

  return (
    <div class="backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div
        class="modal"
        role="dialog"
        aria-label="New issue"
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
        }}
      >
        <h2>New issue</h2>
        <input ref={(el) => (titleField = el)} id="new-title" type="text" placeholder="Issue title" value={title()} onInput={(e) => setTitle(e.currentTarget.value)} />
        <textarea
          ref={(el) => (descriptionField = el)}
          id="new-description"
          placeholder="Add a description…"
          value={description()}
          onInput={(e) => setDescription(e.currentTarget.value)}
        />
        <div class="modal-foot">
          <StatusPicker variant="pill" value={status()} onPick={setStatus} />
          <PriorityPicker variant="pill" value={priority()} onPick={setPriority} />
          <span class="spacer" />
          <button class="btn" onClick={() => props.onClose()}>
            Cancel
          </button>
          <button class="btn primary" id="create" disabled={!ready()} onClick={submit} title="Create (Cmd/Ctrl+Enter)">
            Create issue
          </button>
        </div>
      </div>
    </div>
  );
}
