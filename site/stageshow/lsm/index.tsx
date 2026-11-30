import { Badge, Bar, Chip, Collapse, Connector, Roll, Stage, Text, type Act, type Layout } from "../kit";
import { ACCENT, tokens, type SceneTheme } from "../look.ts";
import { COMPACT_BELOW, SIZES } from "../sizes.ts";
import "./lsm.css";

// A generic LSM storage engine, as a system story with no cursor. Each write is appended to the log and placed in
// key order in the table in memory. The full table is saved as a new sorted file, and the log and the table start
// empty. Compaction merges two sorted files into a new, bigger one, and the old files go. Three more writes leave
// the log out of order and the table in order, which is the still. Plays once.

type Props = { readonly theme: SceneTheme };

type Event =
  | { readonly kind: "write"; readonly key: string }
  | { readonly kind: "save"; readonly file: string }
  | { readonly kind: "empty" }
  | { readonly kind: "merge"; readonly from: readonly string[]; readonly into: string }
  | { readonly kind: "drop"; readonly files: readonly string[] };

type Frame = {
  /** The latest write, shown in the write strip and marked in the log and the table. */
  readonly last: string | undefined;
  /** Keys in arrival order. */
  readonly log: readonly string[];
  /** The same keys; the table draws them in key order. */
  readonly table: readonly string[];
  /** Files on disk, newest first. */
  readonly files: readonly string[];
  /** The keys of every file the story writes, by name. A file is written once and never changed. */
  readonly written: Readonly<Record<string, readonly string[]>>;
  /** The files compaction is reading. */
  readonly merging: readonly string[];
  readonly saved: boolean;
  readonly compacted: boolean;
};

const CAPACITY = 4;

const START: Frame = {
  last: undefined,
  log: ["mango", "apple"],
  table: ["mango", "apple"],
  files: ["file 1"],
  written: { "file 1": ["fig", "lime", "pear"] },
  merging: [],
  saved: false,
  compacted: false,
};

/** The story in order: each beat is one event and how long its frame holds. */
const BEATS: readonly { readonly event: Event; readonly hold: number; readonly mark?: string }[] = [
  { event: { kind: "write", key: "kiwi" }, hold: 1300, mark: "write" },
  { event: { kind: "write", key: "cherry" }, hold: 1400, mark: "full" },
  { event: { kind: "save", file: "file 2" }, hold: 1000, mark: "save" },
  { event: { kind: "empty" }, hold: 1300 },
  { event: { kind: "merge", from: ["file 2", "file 1"], into: "file 3" }, hold: 1100, mark: "compaction" },
  { event: { kind: "drop", files: ["file 2", "file 1"] }, hold: 1300 },
  { event: { kind: "write", key: "plum" }, hold: 900, mark: "again" },
  { event: { kind: "write", key: "banana" }, hold: 900 },
  { event: { kind: "write", key: "date" }, hold: 1600 },
];

function apply(f: Frame, e: Event): Frame {
  switch (e.kind) {
    case "write":
      return { ...f, last: e.key, log: [...f.log, e.key], table: [...f.table, e.key] };
    case "save":
      return { ...f, saved: true, files: [e.file, ...f.files], written: { ...f.written, [e.file]: [...f.table].sort() } };
    case "empty":
      return { ...f, log: [], table: [] };
    case "merge": {
      const keys = e.from.flatMap((name) => f.written[name]!).sort();
      return { ...f, compacted: true, merging: e.from, files: [e.into, ...f.files], written: { ...f.written, [e.into]: keys } };
    }
    case "drop":
      return { ...f, merging: [], files: f.files.filter((name) => !e.files.includes(name)) };
  }
}

/** The scene's one state is how many beats have played; every frame follows from the beats. */
type S = { played: number };

const FRAMES = BEATS.reduce<Frame[]>((frames, { event }) => [...frames, apply(frames.at(-1)!, event)], [START]);
const END = FRAMES.at(-1)!;

/** Every key the log ever holds, in arrival order, and the same keys in key order for the table. */
const ARRIVALS = [...START.log, ...BEATS.flatMap(({ event }) => (event.kind === "write" ? [event.key] : []))];
const SORTED = [...ARRIVALS].sort();
/** Every file ever on disk, newest first. */
const FILES = Object.keys(END.written).reverse();
/** Older, bigger files from earlier compactions, as filler under the story's files. */
const OLDER = [[44, 52, 40, 60, 48, 56, 44, 52], [52, 40, 56, 44, 60, 48, 40, 52]];

/** A file's keys, a line of chips each. On a phone a big file takes two lines. */
const lines = <T,>(keys: readonly T[], layout: Layout) => (layout === "wide" ? [keys] : [keys.slice(0, 4), keys.slice(4)].filter((line) => line.length > 0));

async function script(a: Act<S>) {
  await a.wait(700);
  for (const [i, { hold, mark }] of BEATS.entries()) {
    if (mark) a.mark(mark);
    a.put({ played: i + 1 });
    await a.wait(hold);
  }
}

function Keys({ keys, held, last, target }: { keys: readonly string[]; held: readonly string[]; last: string | undefined; target: string }) {
  return (
    <div className="lsm-keys" data-target={target}>
      {keys.map((key) => (
        <Chip key={key} show={held.includes(key)} gap={6} className="lsm-key" data-last={key === last || undefined}>
          {key}
        </Chip>
      ))}
      <span className="lsm-empty" data-in={held.length === 0 || undefined}>
        empty
      </span>
    </div>
  );
}

function Head({ title, where, badge, on, target }: { title: string; where: string; badge?: string; on?: boolean; target?: string }) {
  return (
    <header className="lsm-head" data-target={target}>
      <Text className="lsm-title">{title}</Text>
      <Text className="lsm-where">{where}</Text>
      {badge && (
        <span className="lsm-badge" data-in={on || undefined}>
          <Badge tone="accent">{badge}</Badge>
        </span>
      )}
    </header>
  );
}

export default function Lsm({ theme }: Props) {
  const { wide, compact } = SIZES.lsm;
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
      className="lsm"
    >
      {(s, rect, layout) => {
        const f = FRAMES[s.played]!;
        const strip = rect("write");
        const log = rect("log");
        const logKeys = rect("log-keys");
        const table = rect("table");
        const tableHead = rect("table-head");
        const tableKeys = rect("table-keys");
        const disk = rect("files");
        const measured = strip.width > 0 && log.width > 0 && table.width > 0 && disk.width > 0;
        const wide = layout === "wide";
        // Wide, the write sits over both halves; on a phone it sits between the log above and the table below.
        const logX = wide ? log.x + log.width / 2 : strip.x + strip.width / 2;
        const tableX = wide ? table.x + table.width / 2 : logX;
        const write = (
          <section className="lsm-strip" data-target="write">
            <Text className="lsm-title">write</Text>
            <span className="lsm-written">
              <Roll>{f.last ?? ""}</Roll>
            </span>
          </section>
        );
        return (
          <>
            {wide && write}
            <section className="lsm-card">
              <div className="lsm-memory">
                <div className="lsm-half" data-target="log">
                  <Head title="log (WAL)" where="arrival order" />
                  <Keys keys={ARRIVALS} held={f.log} last={f.last} target="log-keys" />
                </div>
                {!wide && write}
                <div className="lsm-half" data-target="table">
                  <Head title="table in memory" where="key order" badge="full" on={f.table.length === CAPACITY} target="table-head" />
                  <Keys keys={SORTED} held={f.table} last={f.last} target="table-keys" />
                </div>
              </div>

              <div className="lsm-files" data-target="files">
                <Head title="sorted files" where="never edited" badge="compaction" on={f.compacted} />
                <div className="lsm-list">
                  {FILES.map((name) => (
                    <Collapse key={name} open={f.files.includes(name)}>
                      <div
                        className="lsm-file"
                        data-merging={f.merging.includes(name) || undefined}
                        data-new={(name === f.files[0] && !START.files.includes(name)) || undefined}
                      >
                        <Text className="lsm-name">{name}</Text>
                        {lines(END.written[name]!, layout).map((line, i) => (
                          <span key={i} className="lsm-keys">
                            {line.map((key) => (
                              <Chip key={key} gap={6} className="lsm-key">
                                {key}
                              </Chip>
                            ))}
                          </span>
                        ))}
                      </div>
                    </Collapse>
                  ))}
                  {OLDER.map((widths, i) => (
                    <div key={i} className="lsm-file">
                      <Bar w={36} h={7} r={3.5} tone={2} />
                      {lines(widths, layout).map((line, j) => (
                        <span key={j} className="lsm-keys">
                          {line.map((w, k) => (
                            <Bar key={k} w={w} h={24} r={12} tone={1} />
                          ))}
                        </span>
                      ))}
                    </div>
                  ))}
                </div>
              </div>
            </section>

            {measured && (
              <>
                {wide ? (
                  <>
                    <Connector show={s.played > 0} route="straight" arrow from={{ x: logX, y: strip.y + strip.height + 5 }} to={{ x: logX, y: log.y - 5 }} />
                    <Connector show={s.played > 0} route="straight" arrow from={{ x: tableX, y: strip.y + strip.height + 5 }} to={{ x: tableX, y: table.y - 5 }} />
                  </>
                ) : (
                  <>
                    <Connector show={s.played > 0} route="straight" arrow from={{ x: logX, y: strip.y - 5 }} to={{ x: logX, y: logKeys.y + logKeys.height + 8 }} />
                    <Connector show={s.played > 0} route="straight" arrow from={{ x: tableX, y: strip.y + strip.height + 5 }} to={{ x: tableX, y: tableHead.y - 8 }} />
                  </>
                )}
                <Connector show={f.saved} route="straight" arrow from={{ x: tableX, y: tableKeys.y + tableKeys.height + 8 }} to={{ x: tableX, y: disk.y + 22 }} />
              </>
            )}
          </>
        );
      }}
    </Stage>
  );
}
