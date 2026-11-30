import { Portal, type JSX } from "@solidjs/web";
import { createSignal, For, onSettled, Show, type ParentProps } from "solid-js";
import { Check } from "./icons.tsx";

type Choice = { readonly kind: "item"; readonly label: string; readonly icon?: () => JSX.Element; readonly checked?: boolean; onSelect(): void };
export type MenuEntry = Choice | { readonly kind: "heading"; readonly label: string } | { readonly kind: "separator" };

export const item = (label: string, onSelect: () => void, extra: { icon?: () => JSX.Element; checked?: boolean } = {}): Choice => ({
  kind: "item",
  label,
  onSelect,
  ...extra,
});

interface MenuButtonProps {
  readonly class: JSX.ClassValue;
  readonly title?: string;
  readonly entries: readonly MenuEntry[];
  readonly keepOpen?: boolean;
}

export function MenuButton(props: ParentProps<MenuButtonProps>) {
  const [anchor, setAnchor] = createSignal<DOMRect>();
  let button!: HTMLButtonElement;
  return (
    <>
      <button
        ref={(el) => (button = el)}
        class={props.class}
        title={props.title}
        aria-haspopup="menu"
        aria-expanded={anchor() ? "true" : "false"}
        onClick={(e) => {
          e.stopPropagation();
          setAnchor(anchor() ? undefined : e.currentTarget.getBoundingClientRect());
        }}
      >
        {props.children}
      </button>
      <Show when={anchor()}>
        {(rect) => <Popover anchor={rect()} button={button} entries={props.entries} keepOpen={props.keepOpen} onClose={() => setAnchor(undefined)} />}
      </Show>
    </>
  );
}

interface PopoverProps {
  readonly anchor: DOMRect;
  readonly button: HTMLElement;
  readonly entries: readonly MenuEntry[];
  readonly keepOpen?: boolean;
  onClose(): void;
}

function Popover(props: PopoverProps) {
  let menu!: HTMLDivElement;
  // Under its button until the menu is measured, then moved to stay on screen.
  const [measured, setPos] = createSignal<{ top: number; left: number }>();
  const pos = () => measured() ?? { top: props.anchor.bottom + 4, left: props.anchor.left };

  onSettled(() => {
    const { width, height } = menu.getBoundingClientRect();
    const top = props.anchor.bottom + 4 + height > innerHeight - 8 ? Math.max(8, props.anchor.top - height - 4) : props.anchor.bottom + 4;
    setPos({ top, left: Math.max(8, Math.min(props.anchor.left, innerWidth - width - 8)) });
    menu.querySelector<HTMLElement>("[role=menuitem]")?.focus();

    const down = (e: PointerEvent) => {
      if (!menu.contains(e.target as Node) && !props.button.contains(e.target as Node)) props.onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // The menu takes the key, so the page or dialog under it stays open.
        e.stopPropagation();
        props.onClose();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const items = [...menu.querySelectorAll<HTMLElement>("[role=menuitem]")];
        const at = items.indexOf(document.activeElement as HTMLElement);
        items.at((at + (e.key === "ArrowDown" ? 1 : -1)) % items.length)?.focus();
      }
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
    };
  });

  const pick = (entry: Choice) => {
    entry.onSelect();
    if (!props.keepOpen) props.onClose();
  };

  return (
    <Portal>
      {/* A click in the menu stays in it: the list row it may sit in opens the issue on a click. */}
      <div ref={(el) => (menu = el)} class="menu" role="menu" style={{ top: `${pos().top}px`, left: `${pos().left}px` }} onClick={(e) => e.stopPropagation()}>
        <For each={props.entries} keyed={false}>
          {(entry) => <Entry entry={entry()} pick={pick} />}
        </For>
      </div>
    </Portal>
  );
}

function Entry(props: { entry: MenuEntry; pick(entry: Choice): void }) {
  return (
    <>
      {props.entry.kind === "separator" ? (
        <div class="menu-sep" />
      ) : props.entry.kind === "heading" ? (
        <div class="menu-head">{props.entry.label}</div>
      ) : (
        <ChoiceItem entry={props.entry} pick={props.pick} />
      )}
    </>
  );
}

function ChoiceItem(props: { entry: Choice; pick(entry: Choice): void }) {
  return (
    <button role="menuitem" class="menu-item" onClick={() => props.pick(props.entry)}>
      {props.entry.icon?.()}
      <span>{props.entry.label}</span>
      <span class="tick">
        <Show when={props.entry.checked}>
          <Check />
        </Show>
      </span>
    </button>
  );
}
