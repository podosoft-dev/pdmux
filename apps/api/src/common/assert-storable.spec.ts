import { describe, expect, it } from "bun:test";
import { AppException } from "./app-exception";
import { assertStorable, wellFormedDeep } from "./text-cut";

const failure = (fields: Record<string, unknown>, limits?: { depth: number; count: number }): AppException | null => {
  try {
    assertStorable(fields, limits);
    return null;
  } catch (error) {
    if (error instanceof AppException) return error;
    throw error;
  }
};
const said = (fields: Record<string, unknown>): string | null => {
  const refusal = failure(fields);
  return refusal ? `${refusal.code} ${refusal.statusCode} ${refusal.message}` : null;
};
const nested = (levels: number): unknown => {
  let value: unknown = "x";
  for (let level = 0; level < levels; level += 1) value = { n: value };
  return value;
};

describe("[TC-PDFLOW-461] assertStorable walks the strings of a JSON value, keys too, within a bound", () => {
  it("refuses a NUL or a lone surrogate anywhere in a value, naming its path and never the text", () => {
    expect(said({ a: "ok", b: { c: ["x", { d: "y\u0000z" }] } })).toBe("TEXT_NOT_STORABLE 400 The text has a character that cannot be stored: b.c[1].d");
    expect(said({ k: { "key\ud800": 1 } })).toContain(": k");
    expect(said({ list: ["a", "b\udc00"] })).toContain(": list[1]");
    expect(said({ a: "x\u0000", b: ["y\ud800"] })).toContain(": a, b[0]");
    expect(failure({ a: "x\u0000" })?.details).toEqual({ fields: ["a"] });
    expect(said({ a: "secret\u0000" })).not.toContain("secret");
    expect(said({ a: { "secret\u0000": 1 } })).not.toContain("secret");
  });

  it("passes text as typed: emoji, combining marks, controls other than NUL, numbers, booleans and null", () => {
    expect(said({ a: "\u{1F600} é tab\t nl\n", b: { c: [1, true, null, "\u{1F600}"] }, d: undefined })).toBeNull();
  });

  it("holds the depth bound at 12 levels of objects: 12 pass, 13 are refused with a code of their own", () => {
    expect(said({ deep: nested(12) })).toBeNull();
    const refusal = failure({ deep: nested(13) });
    expect([refusal?.code, refusal?.statusCode]).toEqual(["TEXT_TOO_COMPLEX", 400]);
    expect(refusal?.message).not.toContain("character");
  });

  it("holds the count bound at 20,000 values (the list itself is one): 19,999 strings pass, 20,000 are refused with a code of their own", () => {
    expect(said({ many: Array.from({ length: 19_999 }, () => "x") })).toBeNull();
    expect(failure({ many: Array.from({ length: 20_000 }, () => "x") })?.code).toBe("TEXT_TOO_COMPLEX");
    // Keys count too.
    expect(failure({ many: Object.fromEntries(Array.from({ length: 20_001 }, (_, index) => [`k${index}`, 1])) })?.code).toBe("TEXT_TOO_COMPLEX");
  });

  it("counts every value, numbers too: 20,000 numbers in a list are past the bound", () => {
    expect(said({ n: Array.from({ length: 19_999 }, () => 1) })).toBeNull();
    expect(failure({ n: Array.from({ length: 20_000 }, () => 1) })?.code).toBe("TEXT_TOO_COMPLEX");
  });

  it("walks as deep as the caller's limits say, and counts nothing when told not to", () => {
    const limits = { depth: 24, count: Number.POSITIVE_INFINITY };
    expect(said({ deep: nested(23) })).toContain("TEXT_TOO_COMPLEX");
    expect(failure({ deep: nested(23) }, limits)).toBeNull();
    expect(failure({ many: Array.from({ length: 50_000 }, () => "x") }, limits)).toBeNull();
    expect(failure({ bad: ["x\u0000"] }, limits)?.code).toBe("TEXT_NOT_STORABLE");
  });

  it("cuts a path made of a caller's key to 200 characters, in the message and in fields", () => {
    const key = "k".repeat(200_000);
    const refusal = failure({ a: { [key]: "x\u0000" } });
    const [path] = (refusal?.details as { fields: string[] }).fields;
    expect(Array.from(path ?? "").length).toBeLessThanOrEqual(200);
    expect(refusal?.message.length).toBeLessThan(300);
  });

  it("cleans a bad character out of a key as well as out of a value", () => {
    expect(wellFormedDeep({ ["k\u0000"]: "v\u0000", n: { ["a\ud800"]: 1 } }) as unknown).toEqual({ "k\ufffd": "v\ufffd", n: { "a\ufffd": 1 } });
  });

  it("[TC-PDFLOW-566] counts an empty array and an empty object as values: one value over the bound is past it", () => {
    // The outer array is a value too, so 19,999 empty ones inside it reach the bound and 20,000 pass it.
    expect(said({ list: Array.from({ length: 19_999 }, () => []) })).toBeNull();
    expect(failure({ list: Array.from({ length: 20_000 }, () => []) })?.code).toBe("TEXT_TOO_COMPLEX");
    expect(failure({ list: Array.from({ length: 20_000 }, () => ({})) })?.code).toBe("TEXT_TOO_COMPLEX");
  });

  it("[TC-PDFLOW-567] shows a key that is not a plain identifier as a placeholder, never as the key itself", () => {
    const odd = "x\"].a[0]\u0001y";
    const refusal = failure({ a: { [odd]: { inner: "v\u0000" } } });
    const [path] = (refusal?.details as { fields: string[] }).fields;
    expect(path).toBe("a[\u2026].inner");
    expect(refusal?.message).not.toContain("x\"]");
    expect(refusal?.message).not.toContain("\u0001");
    // A plain identifier is named as it is.
    expect(((failure({ a: { plain: "v\u0000" } })?.details as { fields: string[] }).fields)[0]).toBe("a.plain");
  });
});
