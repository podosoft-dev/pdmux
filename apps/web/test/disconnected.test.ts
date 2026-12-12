import { describe, expect, it } from "vitest";
import { disconnectedFor, disconnectedWords } from "../src/lib/dashboard/disconnected";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

describe("[TC-PDWEB-084] an offline host says how long it has been gone", () => {
  it("counts minutes, then hours, then days", () => {
    expect(disconnectedFor(ago(20_000), NOW)).toEqual({ unit: "minute", value: 1 });
    expect(disconnectedFor(ago(45 * 60_000), NOW)).toEqual({ unit: "minute", value: 45 });
    expect(disconnectedFor(ago(2 * 3_600_000 + 5 * 60_000), NOW)).toEqual({ unit: "hour", value: 2 });
    expect(disconnectedFor(ago(47 * 3_600_000), NOW)).toEqual({ unit: "hour", value: 47 });
    expect(disconnectedFor(ago(3 * 86_400_000), NOW)).toEqual({ unit: "day", value: 3 });
  });
  it("is null for a host that never reported", () => {
    expect(disconnectedFor(null, NOW)).toBeNull();
    expect(disconnectedFor("not a date", NOW)).toBeNull();
  });
});

describe("[TC-PDWEB-084] disconnectedWords", () => {
  const copy = { disconnected: "disconnected {age}", never: "never connected", days: "{n}d", hours: "{n}h", minutes: "{n}m" };
  const now = Date.parse("2026-12-12T12:00:00Z");
  it("says how long, in the catalogue's words", () => {
    expect(disconnectedWords("2026-12-12T10:00:00Z", now, copy)).toBe("disconnected 2h");
    expect(disconnectedWords("2026-12-09T12:00:00Z", now, copy)).toBe("disconnected 3d");
  });
  it("says never for a host that never reported", () => {
    expect(disconnectedWords(null, now, copy)).toBe("never connected");
  });
});
