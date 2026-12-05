/**
 * One interface over the browsers the harness drives: Chrome over CDP (`bench/driver/chrome.ts`, so `CHROME_PATH` can point
 * at `docs/research/android-device-run/android-chrome.mjs`), and Safari over WebDriver (`/usr/bin/safaridriver`).
 */
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { launchChrome } from "../../../bench/driver/chrome.ts";

export type BrowserTab = {
  /** Evaluate an expression that yields a Promise; resolve with its JSON value. */
  evaluate<T>(expression: string, timeoutMs: number): Promise<T>;
  close(): Promise<void>;
};

export type Browser = {
  readonly name: string;
  readonly version: string;
  openTab(url: string): Promise<BrowserTab>;
  /** Before a cold tab: nothing of the last page is left running, and its locks had `waitMs` to free. */
  settle(waitMs: number): Promise<void>;
  close(): Promise<void>;
};

/** The expression every page answers: its result, once the page has run. */
export const RESULT = "window.result";

export async function inTab<T>(browser: Browser, url: string, run: (tab: BrowserTab) => Promise<T>): Promise<T> {
  const tab = await browser.openTab(url);
  try {
    await tab.evaluate(RESULT, 60_000);
    return await run(tab);
  } finally {
    await tab.close().catch(() => undefined);
  }
}

export type Run = Record<string, any> & { t: Record<string, number>; bad: number[]; loadMark: string | null };
export type Round = { cold?: Run; warm?: Run; error?: string };

/** A fresh tab, then a reload of it. */
export async function sample(browser: Browser, url: string, wait: number): Promise<Round> {
  await browser.settle(wait);
  let tab: BrowserTab | undefined;
  try {
    tab = await browser.openTab(url);
    const cold = await tab.evaluate<Run>(RESULT, 60_000);
    const mark = String(Math.random());
    await tab.evaluate(`(sessionStorage.setItem('qc.mark', '${mark}'), setTimeout(() => location.reload(), 0), 1)`, 10_000);
    for (let tries = 0; ; tries++) {
      // The old document answers until the reload replaces it, and an evaluate that meets the navigation fails: ask again.
      const warm = await tab.evaluate<Run>(RESULT, 60_000).catch(() => undefined);
      if (warm?.loadMark === mark) return { cold, warm };
      if (tries > 400) throw new Error("the reload never came back");
      await sleep(25);
    }
  } catch (error) {
    return { error: String((error as Error).message).slice(0, 300) };
  } finally {
    await tab?.close().catch(() => undefined);
  }
}

export async function launch(kind: string, opts: { headless: boolean }): Promise<Browser> {
  if (kind === "chrome") return launchChromeBrowser(opts.headless);
  if (kind === "safari") return launchSafari();
  throw new Error(`unknown browser ${kind}: chrome or safari`);
}

async function launchChromeBrowser(headless: boolean): Promise<Browser> {
  // No memory sampler and no wasm hook: both pause a worker at its start, which a timing of a page load must not do.
  const chrome = await launchChrome({ headless, instrument: false, onProgress: () => {} });
  return {
    name: "chrome",
    version: chrome.version,
    openTab: (url) => chrome.openTab(url),
    async settle(waitMs) {
      await chrome.sharedWorkersGone(30_000);
      await sleep(waitMs);
    },
    close: () => chrome.close(),
  };
}

const SAFARIDRIVER = process.env.SAFARIDRIVER ?? "/usr/bin/safaridriver";

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });

type Reply = { value: Record<string, unknown> & { error?: string; message?: string } };

async function launchSafari(): Promise<Browser> {
  const port = await freePort();
  const driver: ChildProcess = spawn(SAFARIDRIVER, ["-p", String(port)], { stdio: "ignore" });
  const stop = () => driver.kill("SIGKILL");
  const call = async (method: string, path: string, body?: object): Promise<Reply["value"]> => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const { value } = (await response.json()) as Reply;
    if (value?.error) throw new Error(`${value.error}: ${value.message}`);
    return value;
  };
  try {
    for (let i = 0; ; i++) {
      if (await fetch(`http://127.0.0.1:${port}/status`).then((r) => r.ok, () => false)) break;
      if (i > 100) throw new Error(`${SAFARIDRIVER} did not answer on port ${port}`);
      await sleep(50);
    }
    let session: Record<string, unknown>;
    try {
      session = await call("POST", "/session", { capabilities: { alwaysMatch: { browserName: "safari" } } });
    } catch (error) {
      throw new Error(
        `Safari refused the WebDriver session: ${(error as Error).message}\n` +
          "Turn on Safari > Develop > Allow Remote Automation (needs the Develop menu: Safari > Settings > Advanced), " +
          "or run `sudo safaridriver --enable` once, then run this again.",
      );
    }
    const id = String(session.sessionId);
    const caps = session.capabilities as { browserVersion?: string };
    const at = (path: string) => `/session/${id}${path}`;
    await call("POST", at("/timeouts"), { script: 600_000, pageLoad: 120_000 });
    const home = String(await call("GET", at("/window")));
    const EVAL = `const done = arguments[arguments.length - 1];
      Promise.resolve().then(() => (0, eval)(arguments[0])).then(
        (v) => done({ ok: true, v }),
        (e) => done({ ok: false, e: String((e && e.stack) || e) }));`;
    return {
      name: "safari",
      version: caps.browserVersion ?? "unknown",
      async openTab(url) {
        const created = (await call("POST", at("/window/new"), { type: "tab" })) as { handle: string };
        await call("POST", at("/window"), { handle: created.handle });
        await call("POST", at("/url"), { url });
        return {
          async evaluate<T>(expression: string, timeoutMs: number): Promise<T> {
            const run = call("POST", at("/execute/async"), { script: EVAL, args: [expression] });
            const timer = sleep(timeoutMs).then(() => {
              throw new Error(`timed out after ${timeoutMs} ms: ${expression.slice(0, 60)}`);
            });
            const out = (await Promise.race([run, timer])) as unknown as { ok: boolean; v?: T; e?: string };
            if (!out.ok) throw new Error(out.e);
            return out.v as T;
          },
          async close() {
            await call("DELETE", at("/window"));
            await call("POST", at("/window"), { handle: home });
          },
        };
      },
      // Safari has no target list to read: give the last page's workers and locks the time.
      settle: (waitMs) => sleep(waitMs + 1000),
      async close() {
        await call("DELETE", `/session/${id}`).catch(() => undefined);
        stop();
      },
    };
  } catch (error) {
    stop();
    throw error;
  }
}
