import { describe, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({ data: {} as { locale?: string } }));
vi.mock("$app/state", () => ({ page }));

import { site } from "#lib/site.svelte.js";
import { formatDateTime, formatDateTimeIn } from "./index";
import { LOCALES } from "./messages";

const AT = "2026-12-12T09:53:53Z";

describe("formatDateTime", () => {
  // The app's own locales (locales/*.json is app-owned), each formatted as itself: a
  // helper that follows the runtime's language fails on every locale but that one.
  it.each(LOCALES)("writes the date in the app's language, not the runtime's: %s", (locale) => {
    page.data = { locale };
    expect(formatDateTime(AT)).toBe(formatDateTimeIn(AT, locale, site.value.timezone));
    expect(formatDateTime(AT, { short: true })).toBe(formatDateTimeIn(AT, locale, site.value.timezone, { short: true }));
  });

  it("uses the site timezone, and the runtime's when the setting is invalid", () => {
    expect(formatDateTimeIn(AT, "ko", "Asia/Seoul")).toBe("2026. 12. 12. 오후 6:53:53");
    expect(formatDateTimeIn(AT, "en", "Asia/Seoul", { short: true })).toBe("12/12/26, 6:53 PM");
    expect(formatDateTimeIn(AT, "en", "Not/AZone")).toMatch(/2026/);
  });
});
