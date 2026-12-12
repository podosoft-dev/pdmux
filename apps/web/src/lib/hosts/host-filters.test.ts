import { describe, expect, it } from "vitest";
import type { HostView } from "#lib/dashboard/types.js";
import { chipCounts, loadKind, matchesSearch, removalNote, shownChips, topUsage } from "./host-filters.js";

const NOW = Date.parse("2026-12-12T00:00:00Z");
const host = (over: Partial<HostView>): HostView =>
  ({ id: "h", label: "build-01", address: "10.0.0.11", agentAddress: null, os: "linux", enabled: true, online: true, lastSeenAt: "2026-12-11T00:00:00Z", agentVersionState: "current", ...over }) as HostView;

describe("hosts page filters", () => {
  it("[TC-PDHOST-038] counts each chip and draws only chips that select something", () => {
    const fleet = [
      host({ id: "a" }),
      host({ id: "b", online: false, agentVersionState: "outdated" }),
      host({ id: "c", online: false, lastSeenAt: null }),
    ];
    const counts = chipCounts(fleet);
    expect(counts).toEqual({ all: 3, online: 1, update: 1, never: 1 });
    expect(shownChips({ all: 2, online: 2, update: 0, never: 0 }, "all")).toEqual(["all", "online"]);
    // The active chip stays even when the fleet moved and it now selects nothing.
    expect(shownChips({ all: 2, online: 2, update: 0, never: 0 }, "update")).toEqual(["all", "online", "update"]);
  });

  it("[TC-PDHOST-038] searches what the row shows, not a loopback address it hides", () => {
    expect(matchesSearch(host({}), "10.0.0")).toBe(true);
    expect(matchesSearch(host({ address: "127.0.0.1" }), "127")).toBe(false);
    expect(matchesSearch(host({}), "BUILD")).toBe(true);
  });

  it("[TC-PDHOST-038] warns before the sweep and never for a host that never connected", () => {
    const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();
    expect(removalNote(daysAgo(26.5), 30, NOW)).toEqual({ kind: "soon", days: 4 });
    expect(removalNote(daysAgo(31), 30, NOW)).toEqual({ kind: "due" });
    expect(removalNote(daysAgo(10), 30, NOW)).toBeNull();
    expect(removalNote(null, 30, NOW)).toBeNull();
    expect(removalNote(daysAgo(31), 0, NOW)).toBeNull();
  });

  it("[TC-PDHOST-038] names the heaviest AI window and colours it as the bars do", () => {
    expect(topUsage([{ provider: "codex", windows: [{ usedPct: 40 }, { usedPct: 92 }] }, { provider: "claude", windows: [{ usedPct: 60 }] }])).toEqual({ provider: "codex", usedPct: 92 });
    expect(topUsage([])).toBeNull();
    expect([loadKind(92), loadKind(80), loadKind(10)]).toEqual(["danger", "warning", "idle"]);
  });
});
