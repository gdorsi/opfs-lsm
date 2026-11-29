import { createEffect, type Accessor } from "solid-js";

/** Sizes the textarea to its text, each time `value` changes. */
export function useAutosize(textarea: Accessor<HTMLTextAreaElement | undefined>, value: Accessor<string>) {
  createEffect(value, () => {
    const el = textarea();
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  });
}
