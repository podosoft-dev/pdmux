import { describe, expect, it } from "vitest";
import type { HostView } from "#lib/dashboard/types.js";
import { chipCounts, fleetOrder, loadKind, matchesSearch, removalNote, shownChips, topUsage, updateOffered } from "./host-filters.js";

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

  it("[TC-PDHOST-042] a host that never connected is not offered an update", () => {
    // Its version is `unknown` because nothing reported one: there is no agent to update.
    expect(updateOffered(host({ lastSeenAt: null, agentVersionState: "unknown" }))).toBe(false);
    expect(updateOffered(host({ agentVersionState: "unknown" }))).toBe(true);
    expect(updateOffered(host({ agentVersionState: "current" }))).toBe(false);
    const counts = chipCounts([host({ id: "a", lastSeenAt: null, agentVersionState: "unknown" }), host({ id: "b", agentVersionState: "outdated" })]);
    expect(counts.update).toBe(1);
  });

  it("[TC-PDHOST-042] lists connected, then disconnected by last seen, then never connected", () => {
    const fleet = [
      host({ id: "never", lastSeenAt: null, online: false, sortOrder: 0 }),
      host({ id: "old", online: false, lastSeenAt: "2026-10-01T00:00:00Z", sortOrder: 1 }),
      host({ id: "live", sortOrder: 5 }),
      host({ id: "recent", online: false, lastSeenAt: "2026-12-10T00:00:00Z", sortOrder: 2 }),
    ];
    expect(fleetOrder(fleet).map((row) => row.id)).toEqual(["live", "recent", "old", "never"]);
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

  it("[TC-PDWEB-551] names an account whose limits have all reset only where no window is heavier, and as nothing used", () => {
    const reset = { provider: "codex", windows: [], reset: { at: 1, age: { known: true, ageMs: 1, unit: "now" as const, value: 0, stale: false } } };
    const used = { provider: "claude", windows: [{ usedPct: 7 }], reset: null };
    for (const agents of [[reset, used], [used, reset]]) expect(topUsage(agents)).toEqual({ provider: "claude", usedPct: 7 });
    const unread = { provider: "gemini", windows: [], reset: null };
    expect(topUsage([unread, reset])).toEqual({ provider: "codex", usedPct: 0, reset: reset.reset });
    expect(topUsage([unread])).toBeNull();
    expect(loadKind(0)).toBe("idle");
  });

  it("[TC-PDWEB-565] gives the age of the value it names, and whether another host measured it", () => {
    const age = (hours: number) => ({ known: true, ageMs: hours * 3_600_000, unit: "hour" as const, value: hours, stale: hours > 2 });
    const windows = [{ usedPct: 20, age: age(0), elsewhere: false }, { usedPct: 82, age: age(3), elsewhere: true }];
    expect(topUsage([{ provider: "claude", windows }])).toEqual({ provider: "claude", usedPct: 82, age: age(3), elsewhere: true });
    expect(topUsage([{ provider: "claude", windows: windows.slice(0, 1) }])).toEqual({ provider: "claude", usedPct: 20, age: age(0), elsewhere: false });
  });
});
