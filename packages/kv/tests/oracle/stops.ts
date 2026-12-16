import { DONE, NEED, RUN_END, WRITE, YIELD, type MergeStop } from "../../src/store/engine.js";
import type { RunEnd } from "../../src/store/sst.js";

/** `length` bytes at `offset` of run `run` of source `source`. */
export type Demand = { readonly source: number; readonly run: number; readonly offset: number; readonly length: number };

/** A merge stop with its fields named, as tests and oracles read and write it. */
export type Stop =
  | { readonly kind: "need"; readonly demands: readonly Demand[] }
  | { readonly kind: "write"; readonly bytes: Uint8Array }
  | { readonly kind: "run-end"; readonly end: RunEnd }
  | { readonly kind: "yield" }
  | { readonly kind: "done" };

export function stopOf([stop, got]: MergeStop): Stop {
  if (stop === NEED) {
    const demands: Demand[] = [];
    for (let i = 0; i < got.length; i += 4) demands.push({ source: got[i]!, run: got[i + 1]!, offset: got[i + 2]!, length: got[i + 3]! });
    return { kind: "need", demands };
  }
  if (stop === WRITE) return { kind: "write", bytes: got };
  if (stop === RUN_END) return { kind: "run-end", end: got };
  return { kind: stop === YIELD ? "yield" : "done" };
}

export function mergeStop(stop: Stop): MergeStop {
  switch (stop.kind) {
    case "need":
      return [NEED, Uint32Array.from(stop.demands.flatMap((d) => [d.source, d.run, d.offset, d.length]))];
    case "write":
      return [WRITE, stop.bytes];
    case "run-end":
      return [RUN_END, stop.end];
    case "yield":
      return [YIELD];
    case "done":
      return [DONE];
  }
}
