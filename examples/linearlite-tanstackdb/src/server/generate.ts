import { generateNKeysBetween } from "fractional-indexing";
import { commentKey, type ServerRow } from "../domain/model.ts";
import type { Stream } from "../domain/stores.ts";

/** A seeded server: every stream's rows in version order, and the head, the last version. */
export type Generated = { readonly rows: { readonly [S in Stream]: readonly ServerRow<S>[] }; readonly head: number };

/** One issue with its body and comments, at consecutive versions. */
export type Thread = { readonly issue: ServerRow<"issues">; readonly body: ServerRow<"bodies">; readonly comments: readonly ServerRow<"comments">[] };

/**
 * A seeded server as `threads` threads in version order, newest `modified` first, so a first sync fills the default
 * list from its first page. `thread(i)` builds thread `i` alone, so a server can make its rows as they are asked for.
 */
export interface Seed {
  readonly threads: number;
  /** The version of the last row of the last thread. */
  readonly head: number;
  /** Thread `i`: the same `issues`, `seed` and `i` give the same rows. */
  thread(i: number): Thread;
}

const WORDS =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum fugiat nulla pariatur excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim id est laborum sync cache index query render latency offline tab worker cursor snapshot".split(
    " ",
  );
const NAMES = ["ada", "grace", "linus", "barbara", "ken", "margaret", "dennis", "radia", "alan", "frances", "edsger", "hedy"];
/** Descriptions and comments draw their sentences from a pool, a few picks per thread instead of a word each. */
const SENTENCES = 4096;
const NOW = Date.UTC(2026, 10, 1);
const YEAR = 365 * 24 * 3600 * 1000;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function source(seed: number) {
  const r = rng(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const sentence = (lo: number, hi: number) => {
    let s = pick(WORDS);
    for (let n = int(lo, hi); n > 1; n--) s += " " + pick(WORDS);
    return s[0]!.toUpperCase() + s.slice(1);
  };
  const hex8 = () => Math.floor(r() * 2 ** 32).toString(16).padStart(8, "0");
  const uuid = () => {
    const h = hex8() + hex8() + hex8() + hex8();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };
  return { r, int, pick, sentence, uuid };
}

/** The seed of thread `i`'s own random numbers. Its first number says whether the thread has a comment. */
const threadSeed = (seed: number, i: number) => Math.imul(i + 1, 0x9e3779b1) ^ seed;
const hasComment = (seed: number, i: number) => rng(threadSeed(seed, i))() < 0.5;

export function seeded(issues: number, seed = 1): Seed {
  const { r, sentence } = source(seed);
  const pool = Array.from({ length: SENTENCES }, () => `${sentence(6, 16)}.`);
  const keys = generateNKeysBetween(null, null, issues);
  for (let i = keys.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [keys[i], keys[j]] = [keys[j]!, keys[i]!];
  }
  /** `first[i]` is the version of thread `i`'s issue; `first[issues]` is one past the head. */
  const first = new Float64Array(issues + 1);
  first[0] = 1;
  for (let i = 0; i < issues; i++) first[i + 1] = first[i]! + (hasComment(seed, i) ? 3 : 2);

  return {
    threads: issues,
    head: first[issues]! - 1,
    thread(i) {
      const t = source(threadSeed(seed, i));
      const comment = t.r() < 0.5;
      const text = (lo: number, hi: number, separator: string) => {
        let s = t.pick(pool);
        for (let n = t.int(lo, hi); n > 1; n--) s += separator + t.pick(pool);
        return s;
      };
      const version = first[i]!;
      // Thread `i` is the `i`th newest: `modified` falls through the year as `i` grows.
      const modified = NOW - Math.floor(((i + t.r()) / issues) * YEAR);
      const created = modified - Math.floor(t.r() * (modified - (NOW - YEAR)));
      const id = t.uuid();
      const issue = {
        id,
        title: t.sentence(3, 8),
        status: t.int(0, 4) as 0 | 1 | 2 | 3 | 4,
        priority: t.int(0, 4) as 0 | 1 | 2 | 3 | 4,
        kanbanorder: keys[i]!,
        username: t.pick(NAMES),
        created,
        modified,
        deleted: false,
        version,
      };
      const body = { id, description: text(2, 6, "\n"), version: version + 1 };
      if (!comment) return { issue, body, comments: [] };
      const cid = t.uuid();
      const at = created + Math.floor(t.r() * (modified - created));
      return { issue, body, comments: [{ key: commentKey(id, cid), id: cid, issue_id: id, body: text(3, 8, " "), username: t.pick(NAMES), created: at, deleted: false, version: version + 2 }] };
    },
  };
}

/** Every row of `seeded(issues, seed)`, the rows `pnpm seed` writes. */
export function generate(issues: number, seed = 1): Generated {
  const s = seeded(issues, seed);
  const rows = { issues: [] as ServerRow<"issues">[], bodies: [] as ServerRow<"bodies">[], comments: [] as ServerRow<"comments">[] };
  for (let i = 0; i < s.threads; i++) {
    const t = s.thread(i);
    rows.issues.push(t.issue);
    rows.bodies.push(t.body);
    rows.comments.push(...t.comments);
  }
  return { rows, head: s.head };
}
