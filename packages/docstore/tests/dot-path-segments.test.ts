import { describe, expect, it } from "vitest";
import { normalizeSchema } from "../src/catalog.js";
import { DocStoreError } from "../src/errors.js";
import type { Schema } from "../src/schema.js";

function codeOf(f: () => unknown): string {
  try {
    f();
  } catch (err) {
    if (err instanceof DocStoreError) return err.code;
    throw err;
  }
  return "no error";
}

const decl = (index: object) => ({ version: 1, collections: { a: { indexes: { x: index } } } }) as unknown as Schema;

describe("a dot path past four segments", () => {
  it("is accepted at four segments", () => {
    expect(codeOf(() => normalizeSchema(decl({ by: "a.b.c.d" })))).toBe("no error");
    expect(codeOf(() => normalizeSchema(decl({ by: "a.b.c.d[]" })))).toBe("no error");
  });

  it.each([
    ["a five-segment field", { by: "a.b.c.d.e" }],
    ["a five-segment field after the first", { by: ["a", "a.b.c.d.e"] }],
    ["a five-segment array field", { by: "a.b.c.d.e[]" }],
    ["a five-segment text field", { by: "a", text: "a.b.c.d.e" }],
  ])("refuses %s with code schema", (_, index) => {
    expect(codeOf(() => normalizeSchema(decl(index)))).toBe("schema");
  });
});
