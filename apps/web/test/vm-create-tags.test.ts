import { describe, expect, it } from "vitest";
import { readTags } from "../src/lib/vm/create-tags";

describe("[TC-PDVM-046] the tags typed for a new machine", () => {
  it("are the parts between commas, each once, and none for an empty line", () => {
    expect(readTags(" worker, gpu ,,worker ")).toEqual({ tags: ["worker", "gpu"], problem: null });
    expect(readTags("  ")).toEqual({ tags: [], problem: null });
  });

  it("[TC-PDVM-044] say which tag cannot be sent, at the limits the API has", () => {
    expect(readTags("worker, two words").problem).toEqual({ kind: "space", tag: "two words" });
    expect(readTags("x".repeat(32)).problem).toBeNull();
    expect(readTags("x".repeat(33)).problem).toEqual({ kind: "long", tag: "x".repeat(33) });
    const many = (count: number): string => Array.from({ length: count }, (_, index) => `t${index}`).join(",");
    expect(readTags(many(32)).problem).toBeNull();
    expect(readTags(many(33)).problem).toEqual({ kind: "many", tag: "" });
  });
});
