import { describe, expect, it } from "vitest";

describe("@opfs-lsm/docstore/internal", () => {
  it("exports the helpers tanstack-db shares with docstore", async () => {
    const internal = await import("@opfs-lsm/docstore/internal");
    expect(Object.keys(internal).sort()).toEqual(["LAST_PAGE", "MAX_RANGES", "closedError", "compareValues", "isDocId", "queryable", "readPath", "wordsOf"]);
  });
});
