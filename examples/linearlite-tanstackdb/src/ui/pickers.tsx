import { PRIORITY_LABELS, STATUS_LABELS, type PriorityCode, type StatusCode } from "../domain/model.ts";
import { PriorityIcon, StatusIcon } from "./icons.tsx";
import { item, MenuButton } from "./menu.tsx";

const CODES = [0, 1, 2, 3, 4] as const;

interface PickerProps<T> {
  readonly value: T;
  onPick(next: T): void;
  readonly variant: "icon" | "field" | "pill";
}

const buttonClass = (variant: PickerProps<unknown>["variant"]) => (variant === "icon" ? "icon-btn" : variant === "pill" ? "pill" : "menu-btn");

export function StatusPicker(props: PickerProps<StatusCode>) {
  const entries = () => CODES.map((c: StatusCode) => item(STATUS_LABELS[c], () => props.onPick(c), { icon: () => <StatusIcon status={c} />, checked: c === props.value }));
  return (
    <MenuButton class={buttonClass(props.variant)} entries={entries()} title={`Status: ${STATUS_LABELS[props.value]}`}>
      <StatusIcon status={props.value} />
      {props.variant !== "icon" && STATUS_LABELS[props.value]}
    </MenuButton>
  );
}

export function PriorityPicker(props: PickerProps<PriorityCode>) {
  const entries = () => CODES.map((c: PriorityCode) => item(PRIORITY_LABELS[c], () => props.onPick(c), { icon: () => <PriorityIcon priority={c} />, checked: c === props.value }));
  return (
    <MenuButton class={buttonClass(props.variant)} entries={entries()} title={`Priority: ${PRIORITY_LABELS[props.value]}`}>
      <PriorityIcon priority={props.value} />
      {props.variant !== "icon" && PRIORITY_LABELS[props.value]}
    </MenuButton>
  );
}
