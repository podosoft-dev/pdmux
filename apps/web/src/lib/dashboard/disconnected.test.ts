import { describe, expect, it } from "vitest";
import { agoWords, disconnectedWords } from "./disconnected";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const copy = { disconnected: "disconnected {age}", never: "never connected", days: "{n}d", hours: "{n}h", minutes: "{n}m", ago: "{age} ago", justNow: "just now" };
const before = (ms: number): string => new Date(NOW - ms).toISOString();

describe("[TC-PDWEB-107] how long since, in the column's units", () => {
  it("says a gone host's absence and a moment's age the same way", () => {
    expect(disconnectedWords(before(2 * 3_600_000), NOW, copy)).toBe("disconnected 2h");
    expect(agoWords(before(5 * 60_000), NOW, copy)).toBe("5m ago");
    expect(agoWords(before(3 * 86_400_000), NOW, copy)).toBe("3d ago");
    expect(agoWords(before(10_000), NOW, copy)).toBe("just now");
    expect(agoWords(null, NOW, copy)).toBe("");
  });
});
