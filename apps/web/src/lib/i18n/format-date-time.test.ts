import { describe, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({ data: {} as { locale?: string } }));
vi.mock("$app/state", () => ({ page }));

import { formatDateTime, formatDateTimeIn } from "./index";

const AT = "2026-12-12T09:53:53Z";

describe("formatDateTime", () => {
  // Both directions, so the test fails on a helper that follows the runtime's language
  // (the browser's, or the server's default) whichever that language is.
  it("writes the date in the app's language, not the runtime's", () => {
    page.data = { locale: "ko" };
    expect(formatDateTime(AT)).toMatch(/오전|오후/);
    expect(formatDateTime(AT, { short: true })).toMatch(/오전|오후/);
    page.data = { locale: "en" };
    expect(formatDateTime(AT)).toMatch(/AM|PM/);
    expect(formatDateTime(AT, { short: true })).not.toMatch(/오전|오후/);
  });

  it("uses the site timezone, and the runtime's when the setting is invalid", () => {
    expect(formatDateTimeIn(AT, "ko", "Asia/Seoul")).toBe("2026. 12. 12. 오후 6:53:53");
    expect(formatDateTimeIn(AT, "en", "Asia/Seoul", { short: true })).toBe("12/12/26, 6:53 PM");
    expect(formatDateTimeIn(AT, "en", "Not/AZone")).toMatch(/2026/);
  });
});
