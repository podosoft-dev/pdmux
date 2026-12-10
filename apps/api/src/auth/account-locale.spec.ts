import { describe, expect, test } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import { normalizeUserLocale, userLocale } from "./account-locale";

describe("normalizeUserLocale", () => {
  test("canonicalizes a language tag", () => {
    expect(normalizeUserLocale("ko")).toBe("ko");
    expect(normalizeUserLocale("pt-br")).toBe("pt-BR");
  });

  test("null or an empty string clears the preference", () => {
    expect(normalizeUserLocale(null)).toBeNull();
    expect(normalizeUserLocale("")).toBeNull();
  });

  test("refuses what is not a language tag", () => {
    for (const value of ["korean!", "k", "ko_KR", 42, `en-${"x".repeat(40)}`]) {
      expect(() => normalizeUserLocale(value)).toThrow(AppException);
    }
  });
});

describe("userLocale", () => {
  test("reads the stored value", () => {
    expect(userLocale({ locale: "ko" })).toBe("ko");
    expect(userLocale({ locale: null })).toBeNull();
    expect(userLocale({})).toBeNull();
    expect(userLocale(null)).toBeNull();
  });
});
