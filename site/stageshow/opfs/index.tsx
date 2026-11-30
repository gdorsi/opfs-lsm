import type { ReactNode } from "react";
import { Badge, Collapse, Icon, Roll, Row, Stage, Text, type Act } from "../kit";
import { ACCENT, tokens, type SceneTheme } from "../look.ts";
import { COMPACT_BELOW, SIZES } from "../sizes.ts";
import "./opfs.css";

// OPFS's two file APIs side by side, as a system story with no cursor. The async API reads a range with
// `file.slice()` and writes with `createWritable()` into a copy that `close()` swaps in for the file. The sync API,
// in a WebWorker only, locks the file with `createSyncAccessHandle()`, reads and writes it in place, and a second
// opener is refused. The calls run in order, async first; the still is the end, with every call answered.

type Props = { readonly theme: SceneTheme };

/**
 * What one side's file looks like after a call: a range being read, the async write's copy and whether it has
 * replaced the file, the sync handle's lock, and the block a write changed (in the copy, or in place).
 */
type FileView = {
  readonly read: boolean;
  readonly copy: boolean;
  readonly swapped: boolean;
  readonly locked: boolean;
  readonly written: boolean;
};

type Call = {
  readonly code: string;
  readonly result: string;
  readonly refused?: boolean;
  readonly who?: string;
  readonly view: FileView;
};

type Side = { readonly key: "async" | "sync"; readonly title: string; readonly where: string; readonly calls: readonly Call[] };

const NONE: FileView = { read: false, copy: false, swapped: false, locked: false, written: false };

const SIDES: readonly Side[] = [
  {
    key: "async",
    title: "Async API",
    where: "in a tab or anywhere",
    calls: [
      { code: "file.slice()", result: "reads a range", view: { ...NONE, read: true } },
      { code: "createWritable()", result: "writes a copy", view: { ...NONE, copy: true, written: true } },
      { code: "close()", result: "copy replaces file", view: { ...NONE, copy: true, swapped: true, written: true } },
    ],
  },
  {
    key: "sync",
    title: "Sync API",
    where: "in a WebWorker only",
    calls: [
      { code: "createSyncAccessHandle()", result: "locked", view: { ...NONE, locked: true } },
      { code: "read()  write()", result: "in place", view: { ...NONE, locked: true, read: true, written: true } },
      { code: "createSyncAccessHandle()", result: "refused", refused: true, who: "a second opener", view: { ...NONE, locked: true, written: true } },
    ],
  },
];

const FILE = "data.bin";
const BLOCKS = 8;
const READ = [1, 2, 3];
const WRITTEN = 5;

/** The calls in the order they run. The scene's one state is how many have run. */
const ORDER = SIDES.flatMap((side) => side.calls.map((_, i) => ({ side: side.key, i })));

type S = { played: number };

async function script(a: Act<S>) {
  await a.wait(700);
  for (const [n, { side, i }] of ORDER.entries()) {
    a.mark(`${side}-${i + 1}`);
    a.put({ played: n + 1 });
    await a.wait(1500);
  }
}

function Blocks({ read, written }: { read: boolean; written: boolean }) {
  return (
    <span className="op-blocks">
      {Array.from({ length: BLOCKS }, (_, i) => (
        <span key={i} className="op-block" data-read={(read && READ.includes(i)) || undefined} data-written={(written && i === WRITTEN) || undefined} />
      ))}
    </span>
  );
}

function FileLine({ name, children, locked }: { name: ReactNode; children: ReactNode; locked?: boolean }) {
  return (
    <div className="op-line">
      <span className="op-name">{name}</span>
      {children}
      <span className="op-lock" data-in={locked || undefined}>
        <Icon name="lock" filled size={14} />
      </span>
    </div>
  );
}

/** `ran`: how many of the side's calls have run. `latest`: the last call to run is on this side. */
function Panel({ side, ran, latest }: { side: Side; ran: number; latest: boolean }) {
  const view = ran > 0 ? side.calls[ran - 1]!.view : NONE;
  const sync = side.key === "sync";
  return (
    <div className="op-half" data-target={side.key}>
      <header className="op-head">
        <Text className="op-title">{side.title}</Text>
        <Text className="op-where">{side.where}</Text>
      </header>
      <div className="op-calls">
        {side.calls.map((call, i) => (
          <Row
            key={i}
            pad={0}
            className="op-call"
            data-ran={i < ran || undefined}
            data-now={(latest && i === ran - 1) || undefined}
            title={<Text className="op-code">{call.code}</Text>}
            subtitle={call.who ? <Text className="op-who">{call.who}</Text> : undefined}
          >
            <span className="op-result" data-in={i < ran || undefined}>
              <Badge tone={call.refused ? "danger" : "accent"}>{call.result}</Badge>
            </span>
          </Row>
        ))}
      </div>
      <div className="op-file">
        {sync ? (
          <FileLine name={FILE} locked={view.locked}>
            <Blocks read={view.read} written={view.written} />
          </FileLine>
        ) : (
          <>
            <Collapse open={!view.swapped}>
              <FileLine name={FILE}>
                <Blocks read={view.read} written={false} />
              </FileLine>
            </Collapse>
            <Collapse open={view.copy}>
              <FileLine name={<Roll>{view.swapped ? FILE : "copy"}</Roll>}>
                <Blocks read={false} written={view.written} />
              </FileLine>
            </Collapse>
          </>
        )}
      </div>
    </div>
  );
}

export default function Opfs({ theme }: Props) {
  const { wide, compact } = SIZES.opfs;
  return (
    <Stage<S>
      width={wide[0]}
      height={wide[1]}
      compact={{ below: COMPACT_BELOW, width: compact[0], height: compact[1] }}
      initial={{ played: 0 }}
      poster={{ played: ORDER.length }}
      script={script}
      play="once"
      theme={theme}
      accent={ACCENT}
      tokens={tokens(theme)}
      className="op"
    >
      {(s) => (
        <section className="op-card">
          {SIDES.map((side) => (
            <Panel
              key={side.key}
              side={side}
              ran={ORDER.slice(0, s.played).filter((call) => call.side === side.key).length}
              latest={ORDER[s.played - 1]?.side === side.key}
            />
          ))}
        </section>
      )}
    </Stage>
  );
}
