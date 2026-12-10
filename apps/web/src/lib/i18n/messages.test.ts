import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMessages, defaultLocale, matchLocale, resolvePageLocale } from "./messages";

describe("loadMessages", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reuses one merged catalog per locale pair in a build", async () => {
    vi.stubEnv("DEV", false);

    const korean = await loadMessages("ko", "en");

    expect(korean.nav.users).toBe("회원");
    expect(await loadMessages("ko", "en")).toBe(korean);
    expect(await loadMessages("KO", null)).toBe(korean);
    expect(await loadMessages("en", "en")).not.toBe(korean);
  });

  it("merges again in development so edited catalogs appear", async () => {
    vi.stubEnv("DEV", true);

    const first = await loadMessages("en");
    const second = await loadMessages("en");

    expect(second).not.toBe(first);
    expect(second).toEqual(first);
  });
});

describe("resolvePageLocale", () => {
  it("prefers the person's language, then the cookie, the site, and the app default", () => {
    expect(resolvePageLocale({ preference: "ko", cookie: "en", site: "en" })).toBe("ko");
    expect(resolvePageLocale({ preference: null, cookie: "ko", site: "en" })).toBe("ko");
    expect(resolvePageLocale({ preference: null, cookie: undefined, site: "ko" })).toBe("ko");
    expect(resolvePageLocale({})).toBe(defaultLocale);
  });

  it("skips a preference the app has no catalog for", () => {
    expect(resolvePageLocale({ preference: "xx", cookie: "ko" })).toBe("ko");
    expect(matchLocale("xx")).toBeNull();
    expect(matchLocale("KO")).toBe("ko");
  });
});
