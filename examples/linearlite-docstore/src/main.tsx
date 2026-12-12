import { destroyDb, OpfsLsmError, preloadEngine } from "@opfs-lsm/kv";
import { render } from "@solidjs/web";
import { createEffect, createSignal, Errored, isPending, latest, Loading, onSettled, Show } from "solid-js";
import { createApp, type App, type Generating } from "./app.ts";
import "./app.css";
import { Compose } from "./compose.tsx";
import { IssuePage } from "./detail.tsx";
import { IssueList } from "./issues.tsx";
import { live } from "./live.ts";
import type { Item } from "./menu.tsx";
import { SOURCE, failed, type ToDemo } from "./protocol.ts";
import { openStore } from "./store.ts";
import { Toolbar } from "./toolbar.tsx";

// The wasm engine loads while the page renders. `main` awaits it before the clock starts, so network time stays out
// of the open time.
const engine = preloadEngine();

/**
 * The version of the data this app stores, in its database name. Raise it in any change that makes data written before
 * it read differently: a kv or docstore format, or this app's schema. A visitor then starts on a fresh database, and
 * the app frees the old one.
 */
const DATA_VERSION = 15;

const params = new URLSearchParams(location.search);
const NAME = params.get("db") ?? `linearlite-docstore-v${DATA_VERSION}`;
const COUNT = Number(params.get("count")) || 100_000;
// `theme=dark` keeps the dark look on a light system, for a page that embeds the app on a dark background.
if (params.get("theme") === "dark") document.documentElement.dataset.theme = "dark";
const n = (x: number) => x.toLocaleString("en-US");

const width = (g: Generating) => `${(g.written / g.count) * 100}%`;

const Frame = () => <div class="topbar" />;

/** An error that stops the app: the open failed, or a write of generated issues did. */
const [failure, setFailure] = createSignal<{ error: unknown }>();
const fail = (error: unknown) => setFailure({ error });

type Said = { title: string; text: string; action: { label: string; run: () => void } };

const reload = { label: "Reload", run: () => location.reload() };

/** What the app says for each kv error code it can meet before the list is up. Any other error shows its message. */
const FAILURES: Partial<Record<OpfsLsmError["code"], Said>> = {
  unavailable: {
    title: "This browser can't store the issues",
    text: "The app keeps its issues in this browser, and the browser refused the storage it needs.",
    action: reload,
  },
  quota: {
    title: "This browser is out of space for the issues",
    text: "Delete them to free the space and start again.",
    // Earlier builds' databases go too: they can fill the space before this one opens.
    action: { label: "Delete the data", run: () => void Promise.all([destroyDb(NAME), dropRetired()]).finally(() => location.reload()) },
  },
};

/** The page. Until the database is open and the first list is read, the page shows its frame only. */
function Page(props: { app: App | undefined }) {
  return (
    <div class="app">
      <main class="main">
        <Show
          when={failure()}
          fallback={
            <Show when={props.app} fallback={<Frame />}>
              {(app) => (
                <Errored fallback={(error) => <Failed error={error()} />}>
                  <Loading fallback={<Frame />}>
                    <Issues app={app()} />
                  </Loading>
                </Errored>
              )}
            </Show>
          }
        >
          {(stopped) => <Failed error={stopped().error} />}
        </Show>
      </main>
    </div>
  );
}

function Failed(props: { error: unknown }) {
  createEffect(() => props.error, failed);
  const said = (): Said =>
    (props.error instanceof OpfsLsmError && FAILURES[props.error.code]) || {
      title: "Something went wrong",
      text: props.error instanceof Error ? props.error.message : String(props.error),
      action: reload,
    };
  return (
    <>
      <Frame />
      <div class="empty" role="alert">
        <div>
          <h2>{said().title}</h2>
          <p>{said().text}</p>
          <button class="btn" onClick={() => said().action.run()}>
            {said().action.label}
          </button>
        </div>
      </div>
    </>
  );
}

function Issues(props: { app: App }) {
  const total = live(() => props.app.total());
  const empty = live(() => props.app.empty());
  const [composing, setComposing] = createSignal(false);
  const [createMore, setCreateMore] = createSignal(false);
  const generate = () => void props.app.generate(COUNT).catch(fail);
  const data: Item[] = [
    { label: () => <span>Generate {n(COUNT)} more</span>, on: false, pick: generate },
    { label: () => <span>Delete the data</span>, on: false, pick: () => void props.app.deleteAll() },
  ];

  onSettled(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !composing()) props.app.close();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  return (
    <>
      {/* Under the issue page or the new issue dialog, the list takes no focus. */}
      <div class="list-view" inert={props.app.opened() !== undefined || composing() || undefined}>
        <Toolbar
          // The filter as picked, before the list under it is read: the chips answer the click at once.
          filter={latest(props.app.filter)}
          // While a new list is counted, the last total stays on screen, dimmed.
          total={isPending(total) ? undefined : total()}
          data={data}
          progress={props.app.generating() && !empty() ? width(props.app.generating()!) : undefined}
          set={(patch) => props.app.setFilter(patch)}
          create={() => setComposing(true)}
        />
        <IssueList app={props.app} total={total()} hidden={empty()} />
        <Show when={empty()}>
          <div class="empty">
            <Show
              when={props.app.generating()}
              fallback={
                <div id="start">
                  <h2>No issues yet</h2>
                  <p>They are generated in a dedicated WebWorker and stored in this browser.</p>
                  <button class="btn primary" id="demo-generate" onClick={generate}>
                    Generate {n(COUNT)} issues
                  </button>
                </div>
              }
            >
              {(generating) => (
                <div class="demo-progress">
                  <h2>Writing issues</h2>
                  <p class="mono">
                    {n(generating().written)} of {n(generating().count)}
                  </p>
                  <div class="bar">
                    <i style={{ width: width(generating()) }} />
                  </div>
                </div>
              )}
            </Show>
          </div>
        </Show>
      </div>
      <Show when={props.app.opened()}>
        {(id) => (
          <Loading>
            <IssuePage app={props.app} id={id()} />
          </Loading>
        )}
      </Show>
      <Show when={composing()}>
        <Compose create={(draft) => props.app.create(draft)} close={() => setComposing(false)} more={createMore()} setMore={setCreateMore} />
      </Show>
    </>
  );
}

async function main() {
  const [opened, setOpened] = createSignal<App>();
  render(() => <Page app={opened()} />, document.getElementById("root")!);
  await engine;
  const from = performance.now();
  const store = await openStore({ name: NAME });
  const app = createApp(store, { from, ms: performance.now() - from });
  setOpened(app);

  addEventListener("message", (e: MessageEvent<ToDemo & { source?: string }>) => {
    if (e.origin !== location.origin || e.data?.source !== SOURCE) return;
    if (e.data.type === "generate") void app.generate(e.data.count).catch(fail);
    else if (e.data.type === "delete") void app.deleteAll();
  });
  void dropRetired();
}

/**
 * The databases earlier builds stored their issues in: the TanStack DB demo's, the unversioned one, and every lower
 * `DATA_VERSION`. Removed in the background, so a visitor of an earlier build gets the space back. `destroyDb` on a
 * name with nothing stored creates nothing, so it runs on every load.
 */
const RETIRED = [
  "opfs-lsm-home",
  "linearlite-docstore",
  ...Array.from({ length: DATA_VERSION - 1 }, (_, i) => `linearlite-docstore-v${i + 1}`),
].filter((name) => name !== NAME);

async function dropRetired(): Promise<void> {
  for (const name of RETIRED) await destroyDb(name).catch(() => undefined);
}

main().catch(fail);
