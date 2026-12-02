import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReadFs } from "../src/opfs/async-fs.js";
import { destroyHarnessDb, openHarnessDb, __resetMemoryFsForTests } from "../src/testing.js";

const NAME = "close-twice";

function wipe(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${NAME}`);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

beforeEach(async () => {
  __resetMemoryFsForTests(NAME);
  await wipe();
});

afterEach(() => {
  __resetMemoryFsForTests(NAME);
});

/** A handle whose fs quiesces only once `quiet` is called, as a read worker with handles to close does. */
async function openSlowQuiesce() {
  let quiet!: () => void;
  const quiesced = new Promise<void>((resolve) => (quiet = resolve));
  const wrapFs = (fs: ReadFs): ReadFs => ({
    read: (path, offset, length) => fs.read(path, offset, length),
    list: (dir) => fs.list(dir),
    open: (path) => fs.open(path),
    quiesce: () => quiesced,
  });
  const db = await openHarnessDb({ name: NAME, forceMemory: true, wrapFs });
  return { db, quiet };
}

/** Whether `p` settled within a few event-loop turns. */
async function settlesSoon(p: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void p.then(
    () => (settled = true),
    () => (settled = true),
  );
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  return settled;
}

describe("a close while the handle's fs quiesces", () => {
  it("settles a second close() only once the first one did", async () => {
    const { db, quiet } = await openSlowQuiesce();
    const first = db.close();
    const second = db.close();
    expect(await settlesSoon(second)).toBe(false);
    quiet();
    await Promise.all([first, second]);
  });

  it("holds destroyDb until the fs quiesced", async () => {
    const { db, quiet } = await openSlowQuiesce();
    const closing = db.close();
    const destroying = destroyHarnessDb({ name: NAME, forceMemory: true });
    expect(await settlesSoon(destroying)).toBe(false);
    quiet();
    await Promise.all([closing, destroying]);
  });
});
