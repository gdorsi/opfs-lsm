/** The variants, workloads and configurations of the local-tier harness. The driver and the pages share it. */
import { SIZES } from "./data.ts";

/** A result of at most this many characters of JSON goes in the tier. */
export const SMALL = 16 * 1024;
const MIB = 1024 * 1024;

export type Variant = "idb" | "idb-pkg" | "ls-bundle" | "ls-bundle-late" | "ls-bundle-eager" | "ls-keys" | "idb-bundle" | "idb-bundle-obj";
export type Workload = "W1" | "W1b" | "W1w" | "W2" | "W2f";

const smallPage = (power: number) => Array.from({ length: 20 }, (_, i) => Math.round(1024 * 16 ** ((i / 19) ** power)));

export type WorkloadSpec = {
  /** The JSON size of each of the 20 results the page reads. */
  sizes: number[];
  /** The bundle's cap in characters of JSON. */
  cap: number;
  /** Whether other small results fill the bundle up to the cap. */
  fill: boolean;
  what: string;
};

export const WORKLOADS: Record<Workload, WorkloadSpec> = {
  W1: { sizes: smallPage(4), cap: MIB, fill: true, what: "20 small results (1 to 16 KB, 58 KB), bundle full at 1 MiB" },
  W1b: { sizes: smallPage(4), cap: 64 * 1024, fill: true, what: "the same page, bundle full at 64 KiB" },
  W1w: { sizes: smallPage(1), cap: MIB, fill: true, what: "20 small results spread 1 to 16 KB (110 KB), bundle full at 1 MiB" },
  W2: { sizes: SIZES, cap: MIB, fill: false, what: "the step-1 mix (1 to 200 KB), 10 small ones in the bundle" },
  W2f: { sizes: SIZES, cap: MIB, fill: true, what: "the step-1 mix, bundle full at 1 MiB" },
};

export type Config = { id: string; variant: Variant; workload: Workload };

const of = (workload: Workload, variants: Variant[]): Config[] => variants.map((variant) => ({ id: `${workload}-${variant}`, variant, workload }));

/** Every configuration of the read run, in the order the rounds rotate through. */
export const CONFIGS: Config[] = [
  ...of("W1", ["idb-pkg", "idb", "ls-bundle", "ls-bundle-late", "ls-keys", "idb-bundle", "idb-bundle-obj"]),
  ...of("W1b", ["idb", "ls-bundle", "ls-keys", "idb-bundle"]),
  ...of("W1w", ["idb", "ls-bundle", "ls-keys"]),
  ...of("W2", ["idb", "ls-bundle", "ls-keys", "idb-bundle"]),
  ...of("W2f", ["idb", "ls-bundle", "ls-bundle-eager", "ls-keys", "idb-bundle"]),
];

/** The variants whose writes the write run times, each on a full 1 MiB state. */
export const WRITE_VARIANTS: Variant[] = ["idb", "ls-bundle", "ls-keys", "idb-bundle", "idb-bundle-obj"];
export const writeConfig = (variant: Variant): Config => ({ id: `write-${variant}`, variant, workload: "W1" });
