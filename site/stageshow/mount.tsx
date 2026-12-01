import type { ComponentType } from "react";
import { createRoot } from "react-dom/client";
import Features from "./features/index.tsx";
import Hood from "./hood/index.tsx";
import Lsm from "./lsm/index.tsx";
import Reads from "./reads/index.tsx";
import type { SceneName } from "./sizes.ts";
import Stack from "./stack/index.tsx";

const SCENES: Record<SceneName, ComponentType<never>> = {
  features: Features as ComponentType<never>,
  hood: Hood as ComponentType<never>,
  lsm: Lsm as ComponentType<never>,
  reads: Reads as ComponentType<never>,
  stack: Stack as ComponentType<never>,
};

/** Renders one illustration into `el`. A new `run` remounts it, which plays it again from the start. */
export function mount(el: HTMLElement, name: SceneName) {
  const root = createRoot(el);
  const Scene = SCENES[name] as ComponentType<Record<string, unknown>>;
  return {
    render: (props: Record<string, unknown>) => root.render(<Scene key={String(props.run)} {...props} />),
    unmount: () => root.unmount(),
  };
}
