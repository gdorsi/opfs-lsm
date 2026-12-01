import { Fragment, type CSSProperties } from "react";
import { Badge, Bar, Chip, Connector, Roll, Stage, Text, type Act } from "../kit";
import { ACCENT, tokens, type SceneTheme } from "../look.ts";
import { COMPACT_BELOW, SIZES } from "../sizes.ts";
import "./reads.css";

// Why an async OPFS read is slow, as a system story with no cursor. Each async read is a request from the tab to
// the browser process, which looks the file up, opens it, reads it and sends the bytes back, and the next read
// does all of it again. A sync access handle asks the browser process once, to open the file and hand it to the
// worker, and its reads then happen in the worker with nothing crossing. The still is the end: three reads each,
// three opens against one. Plays once.

type Props = { readonly theme: SceneTheme };

type Lane = "async" | "sync";
type Step = "look up" | "open" | "read";

type Event =
  /** A request leaves the tab, or the worker, for the browser process. */
  | { readonly kind: "ask"; readonly lane: Lane }
  /** The browser process does one step of it. */
  | { readonly kind: "work"; readonly lane: Lane; readonly step: Step }
  /** The answer comes back: the bytes for the tab, the open file for the worker. */
  | { readonly kind: "answer"; readonly lane: Lane }
  /** A read inside the worker, which holds the open file. */
  | { readonly kind: "read" }
  /** Nothing is moving. */
  | { readonly kind: "rest" };

type Frame = {
  /** What is moving now, shown on that lane: the packet in flight, the lit step, the tick. */
  readonly lit: { readonly lane: Lane; readonly part: "ask" | Step | "answer" | "tick" } | undefined;
  readonly opens: Readonly<Record<Lane, number>>;
  readonly reads: Readonly<Record<Lane, number>>;
  /** The worker holds the open file. */
  readonly held: boolean;
};

const START: Frame = {
  lit: undefined,
  opens: { async: 0, sync: 0 },
  reads: { async: 0, sync: 0 },
  held: false,
};

const bump = (counts: Readonly<Record<Lane, number>>, lane: Lane) => ({ ...counts, [lane]: counts[lane] + 1 });

function apply(f: Frame, e: Event): Frame {
  switch (e.kind) {
    case "ask":
      return { ...f, lit: { lane: e.lane, part: "ask" } };
    case "work":
      return { ...f, lit: { lane: e.lane, part: e.step }, opens: e.step === "open" ? bump(f.opens, e.lane) : f.opens };
    case "answer":
      return { ...f, lit: { lane: e.lane, part: "answer" }, reads: e.lane === "async" ? bump(f.reads, "async") : f.reads, held: f.held || e.lane === "sync" };
    case "read":
      return { ...f, lit: { lane: "sync", part: "tick" }, reads: bump(f.reads, "sync") };
    case "rest":
      return { ...f, lit: undefined };
  }
}

type Beat = { readonly event: Event; readonly hold: number; readonly mark?: string };

/** One async read: the whole trip, again every time. */
const asyncRead = (mark: string): readonly Beat[] => [
  { event: { kind: "ask", lane: "async" }, hold: 560, mark },
  { event: { kind: "work", lane: "async", step: "look up" }, hold: 300 },
  { event: { kind: "work", lane: "async", step: "open" }, hold: 460 },
  { event: { kind: "work", lane: "async", step: "read" }, hold: 300 },
  { event: { kind: "answer", lane: "async" }, hold: 760 },
];

/** The story in order: each beat is one event and how long its frame holds. */
const BEATS: readonly Beat[] = [
  ...asyncRead("first read"),
  ...asyncRead("second read"),
  ...asyncRead("third read"),
  { event: { kind: "ask", lane: "sync" }, hold: 560, mark: "sync open" },
  { event: { kind: "work", lane: "sync", step: "open" }, hold: 460 },
  { event: { kind: "answer", lane: "sync" }, hold: 760 },
  { event: { kind: "read" }, hold: 380, mark: "sync reads" },
  { event: { kind: "read" }, hold: 380 },
  { event: { kind: "read" }, hold: 380 },
  { event: { kind: "rest" }, hold: 1800 },
];

/** The scene's one state is how many beats have played; every frame follows from the beats. */
type S = { played: number };

const FRAMES = BEATS.reduce<Frame[]>((frames, { event }) => [...frames, apply(frames.at(-1)!, event)], [START]);
const SLOTS = [0, 1, 2];
const STEPS: readonly Step[] = ["look up", "open", "read"];

async function script(a: Act<S>) {
  await a.wait(700);
  for (const [i, { hold, mark }] of BEATS.entries()) {
    if (mark) a.mark(mark);
    a.put({ played: i + 1 });
    await a.wait(hold);
  }
}

function Head({ title, lane, opens }: { title: string; lane: Lane; opens: number }) {
  return (
    <header className="rd-head">
      <Text className="rd-title">{title}</Text>
      <span className="rd-opens" data-lane={lane}>
        <Text className="rd-where">opens</Text>
        <span className="rd-count">
          <Roll align="end">{String(opens)}</Roll>
        </span>
      </span>
    </header>
  );
}

function Far({ lane, f }: { lane: Lane; f: Frame }) {
  const lit = f.lit?.lane === lane ? f.lit.part : undefined;
  const sync = lane === "sync";
  return (
    <div className="rd-box rd-far" data-target={`${lane}-far`} data-quiet={(sync && f.held && f.lit?.part !== "answer") || undefined}>
      <Text className="rd-name">browser process</Text>
      <div className="rd-row">
        {STEPS.map((step) => (
          <Chip key={step} gap={6} className="rd-step" data-step={step} data-lit={lit === step || undefined}>
            {step}
          </Chip>
        ))}
      </div>
    </div>
  );
}

function Near({ lane, f }: { lane: Lane; f: Frame }) {
  const tick = f.lit?.part === "tick" ? f.reads.sync - 1 : -1;
  return (
    <div className="rd-box rd-near" data-target={`${lane}-near`}>
      <header className="rd-box-head">
        <Text className="rd-name">{lane === "async" ? "tab" : "worker"}</Text>
        {lane === "sync" && (
          <span className="rd-badge" data-in={f.held || undefined}>
            <Badge tone="accent">open</Badge>
          </span>
        )}
      </header>
      <div className="rd-row">
        {SLOTS.map((i) =>
          lane === "async" ? (
            <Chip key={i} show={f.reads.async > i} gap={6} className="rd-bytes">
              <Bar w={22} h={5} r={2.5} tone={3} />
            </Chip>
          ) : (
            <Chip key={i} show={f.reads.sync > i} gap={6} className="rd-step" data-lit={tick === i || undefined}>
              read
            </Chip>
          ),
        )}
      </div>
    </div>
  );
}

/** A request or its answer, flying along its line while its beat holds. */
function Packet({ at, to, fly, word }: { at: { x: number; y: number }; to: { x: number; y: number }; fly: boolean; word?: string }) {
  return (
    <Chip
      gap={0}
      className="rd-packet"
      data-fly={fly || undefined}
      style={{ left: at.x, top: at.y, "--dy": `${to.y - at.y}px` } as CSSProperties}
    >
      {word ?? <Bar w={16} h={5} r={2.5} tone={3} />}
    </Chip>
  );
}

export default function Reads({ theme }: Props) {
  const { wide, compact } = SIZES.reads;
  return (
    <Stage<S>
      width={wide[0]}
      height={wide[1]}
      compact={{ below: COMPACT_BELOW, width: compact[0], height: compact[1] }}
      initial={{ played: 0 }}
      poster={{ played: BEATS.length }}
      script={script}
      play="once"
      theme={theme}
      accent={ACCENT}
      tokens={tokens(theme)}
      className="rd"
    >
      {(s, rect) => {
        const f = FRAMES[s.played]!;
        const lanes = (["async", "sync"] as const).map((lane) => ({ lane, near: rect(`${lane}-near`), far: rect(`${lane}-far`) }));
        const measured = lanes.every(({ near, far }) => near.width > 0 && far.width > 0);
        return (
          <>
            <section className="rd-card">
              <div className="rd-lane">
                <Head title="async" lane="async" opens={f.opens.async} />
                <div className="rd-flow">
                  <Near lane="async" f={f} />
                  <Far lane="async" f={f} />
                </div>
              </div>
              <div className="rd-lane">
                <Head title="sync handle" lane="sync" opens={f.opens.sync} />
                <div className="rd-flow">
                  <Near lane="sync" f={f} />
                  <Far lane="sync" f={f} />
                </div>
              </div>
            </section>

            {measured &&
              lanes.map(({ lane, near, far }) => {
                // The request runs down the left line and the answer up the right one, from one box to the other.
                const top = near.y + near.height + 6;
                const bottom = far.y - 6;
                const left = near.x + near.width * 0.3;
                const right = near.x + near.width * 0.7;
                // The lines are there from the start, so a request never outruns its line. The worker's lines go once it holds the file.
                const line = lane === "async" || !f.held || f.lit?.part === "answer";
                const part = f.lit?.lane === lane ? f.lit.part : undefined;
                return (
                  <Fragment key={lane}>
                    <Connector show={line} route="straight" arrow from={{ x: left, y: top }} to={{ x: left, y: bottom }} />
                    <Connector show={line} route="straight" arrow from={{ x: right, y: bottom }} to={{ x: right, y: top }} />
                    <Packet at={{ x: left, y: top + 14 }} to={{ x: left, y: bottom - 14 }} fly={part === "ask"} word={lane === "async" ? "read" : "open"} />
                    <Packet at={{ x: right, y: bottom - 14 }} to={{ x: right, y: top + 14 }} fly={part === "answer"} />
                  </Fragment>
                );
              })}
          </>
        );
      }}
    </Stage>
  );
}
