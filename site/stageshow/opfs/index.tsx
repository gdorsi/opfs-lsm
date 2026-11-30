import { Badge, Row, Stage, Text } from "../kit";
import { ACCENT, tokens, type SceneTheme } from "../look.ts";
import { COMPACT_BELOW, SIZES } from "../sizes.ts";
import "./opfs.css";

// OPFS's two file APIs side by side, as a still on the site's soft gray plate. The async API reads a range with
// `file.slice()` and writes with `createWritable()` into a copy that `close()` swaps in for the file. The sync API, in
// a WebWorker only, locks the file with `createSyncAccessHandle()`, reads and writes it in place, and a second opener
// is refused. Each side lists its calls with what they did.

type Props = { readonly theme: SceneTheme };

type Call = { readonly code: string; readonly result: string; readonly refused?: boolean; readonly who?: string };

type Side = { readonly title: string; readonly where: string; readonly calls: readonly Call[] };

const SIDES: readonly Side[] = [
  {
    title: "Async API",
    where: "in a tab or anywhere",
    calls: [
      { code: "file.slice()", result: "reads a range" },
      { code: "createWritable()", result: "writes a copy" },
      { code: "close()", result: "copy replaces file" },
    ],
  },
  {
    title: "Sync API",
    where: "in a WebWorker only",
    calls: [
      { code: "createSyncAccessHandle()", result: "locked" },
      { code: "read()  write()", result: "in place" },
      { code: "createSyncAccessHandle()", result: "refused", refused: true, who: "a second opener" },
    ],
  },
];

function Column({ side }: { side: Side }) {
  return (
    <div className="op-half">
      <header className="op-head">
        <Text className="op-title">{side.title}</Text>
        <Text className="op-where">{side.where}</Text>
      </header>
      {side.calls.map((call, i) => (
        <Row
          key={i}
          pad={0}
          className="op-call"
          title={<Text className="op-code">{call.code}</Text>}
          subtitle={call.who ? <Text className="op-who">{call.who}</Text> : undefined}
        >
          <Badge tone={call.refused ? "danger" : "accent"}>{call.result}</Badge>
        </Row>
      ))}
    </div>
  );
}

export default function Opfs({ theme }: Props) {
  const { wide, compact } = SIZES.opfs;
  return (
    <Stage
      width={wide[0]}
      height={wide[1]}
      compact={{ below: COMPACT_BELOW, width: compact[0], height: compact[1] }}
      theme={theme}
      accent={ACCENT}
      tokens={tokens(theme)}
      className="op"
    >
      {() => (
        <div className="op-sides">
          {SIDES.map((side) => (
            <Column key={side.title} side={side} />
          ))}
        </div>
      )}
    </Stage>
  );
}
