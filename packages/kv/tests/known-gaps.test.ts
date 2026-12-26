// oxlint-disable vitest/warn-todo -- each todo is a known gap, listed so every test run shows it.
import { describe, it } from "vitest";

/**
 * Behavior on main that no test, drive or formal check covers yet. Each runs as a todo, so the gap shows in every test
 * run; a change that covers one moves it into a real test. tests/dead-host-backpressure.test.ts pins one more gap with
 * `it.fails`.
 */
describe("real browsers", () => {
  it.todo("refuses a WAL append for quota in a real browser (drive quota refuses OPFS writes only; tests/wal-full.test.ts fakes the abort)");
  it.todo("keeps the reserve in Firefox and Safari");
  it.todo("runs the staged writer in Safari's SharedWorker");
  it.todo("shares the reserve between several hosts in a real browser (tests/two-hosts.test.ts runs it in Node only)");
  it.todo("freezes a dedicated Worker host that holds the compaction lock, and freezes the browser itself does (drive freeze forces the ingest lock through DevTools)");
});

describe("versions", () => {
  it.todo("runs two builds of different versions on one database, such as a host without the shared reserve and a handle that posts full-pull with no id");
});

describe("formal models", () => {
  it.todo("delivers changes() to a listener that throws or closes the handle mid-delivery (GenSwitch hands events over in one step)");
  it.todo("loses power during a flush that publishes a manifest and no run, or a file removal that fails");
  it.todo("catches a broken variant of WalOverSst");
  it.todo("models the pending bytes of EngineHost and a tab's head lookup past its own appliedThrough");
  it.todo("fails when boot stops waiting for the open's load before its fallback sync");
});
