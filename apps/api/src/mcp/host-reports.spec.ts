import { describe, expect, it } from "bun:test";
import { agentUsageSchema, muxSessionSchema } from "@pdmux/protocol";

import type { AgentEnrollmentView } from "../agents/agent-enrollments.service";
import { buildSeries, type MetricPoint } from "../metrics/metric-series";
import { enrollmentReport, metricsReport, sessionsReport, usageReport } from "./host-reports";

/**
 * What the MCP read tools hand a model.
 *
 * ⚠ THE FIXTURES ARE THE WIRE SHAPE, PARSED BY THE SAME SCHEMAS THE HEARTBEAT IS.
 * The fakes these tools were tested with before (`{ points: [] }` for a series, `{}`
 * for an enrollment status, an online host with no usage) matched nothing real, so
 * the two defects below passed every test: a host that had been off for days
 * reported its last sessions and budgets as current, and "the installer did redeem
 * its code" came back as "done".
 */

const NOW = Date.parse("2026-12-01T06:00:00Z");
const DAY_AGO = "2026-11-30T06:00:00.000Z";
const nowSec = Math.floor(NOW / 1000);

const usage = [
  agentUsageSchema.parse({
    provider: "claude",
    processes: 2,
    ts: nowSec - 30,
    windows: [
      { key: "session", label: "5h", usedPct: 40, remainingPct: 60, resetsAt: nowSec + 3_600 },
      // Reset an hour ago: describes a spent window, not this one.
      { key: "weekly", label: "Week", usedPct: 5, remainingPct: 95, resetsAt: nowSec - 3_600 },
    ],
  }),
];
const sessions = [
  muxSessionSchema.parse({ name: "w1", backend: "native", attached: 1, windows: 1 }),
  {
    ...muxSessionSchema.parse({
      name: "build",
      backend: "tmux",
      tmuxId: "$3",
      attached: 0,
      windows: 4,
      activity: { state: "idle", source: "hook", profile: "claude", model: "opus", since: nowSec - 60, humanInputAt: nowSec - 90 },
    }),
    previousNames: ["0"],
    automation: { enabled: true, enabledFrom: "organization" as const, wakeOnNotes: false, wakeOnNotesFrom: "session" as const, lease: null, pending: null },
  },
];

describe("[TC-PDMCP-073] sessions and usage", () => {
  it("report nothing for a host that is not online, with when it was last seen", () => {
    // The stored heartbeat is still there — exactly what used to be returned.
    const offline = { online: false, lastSeenAt: DAY_AGO, sessions, usage };

    const s = sessionsReport(offline);
    expect(s).toMatchObject({ online: false, lastSeenAt: DAY_AGO, sessions: [] });
    expect(s.note).toContain(`last seen ${DAY_AGO}`);

    const u = usageReport(offline, NOW);
    expect(u).toMatchObject({ online: false, lastSeenAt: DAY_AGO, agents: [] });
    expect(u.note).toContain("not online");
  });

  it("say a host that never connected never did", () => {
    expect(sessionsReport({ online: false, lastSeenAt: null, sessions: [], usage: [] }).note).toContain("never connected");
    expect(sessionsReport(undefined)).toMatchObject({ online: false, sessions: [] });
  });

  it("[TC-PDAUTO-024][TC-PDMCP-182] report a live host's sessions as they are", () => {
    const report = sessionsReport({ online: true, lastSeenAt: DAY_AGO, sessions, usage });
    expect(report.note).toBeUndefined();
    expect(report.sessions).toEqual([
      { name: "w1", backend: "native", attached: 1, windows: 1 },
      // The id the session_* tools take, what runs there and whether input is allowed —
      // the timestamps stay on the dashboard.
      {
        name: "build",
        backend: "tmux",
        attached: 0,
        windows: 4,
        previousNames: ["0"],
        tmuxId: "$3",
        activity: { state: "idle", profile: "claude", model: "opus" },
        automation: { enabled: true, enabledFrom: "organization", wakeOnNotes: false, wakeOnNotesFrom: "session", leased: false },
      },
    ]);
  });

  it("leave out a budget window whose reset has passed and give times as ISO", () => {
    const report = usageReport({ online: true, lastSeenAt: DAY_AGO, sessions, usage }, NOW);
    expect(report.agents).toEqual([
      {
        provider: "claude",
        processes: 2,
        reportedAt: new Date((nowSec - 30) * 1000).toISOString(),
        windows: [
          { key: "session", label: "5h", usedPct: 40, remainingPct: 60, resetsAt: new Date((nowSec + 3_600) * 1000).toISOString() },
        ],
      },
    ]);
  });

  it("[TC-PDAUTO-617] say when every window of a budget has reset, and nothing of one nobody could read or that is still to reset", () => {
    const row = (extra: object) => agentUsageSchema.parse({ provider: "codex", processes: 0, ts: nowSec - 90_000, windows: [], ...extra });
    const report = (extra: object) => usageReport({ online: true, lastSeenAt: null, sessions: [], usage: [row(extra)] }, NOW).agents;
    const unread = { provider: "codex", processes: 0, reportedAt: new Date((nowSec - 90_000) * 1000).toISOString(), windows: [] };
    expect(report({ resetAt: nowSec - 3_600 })).toEqual([{ ...unread, allResetAt: new Date((nowSec - 3_600) * 1000).toISOString() }]);
    for (const extra of [{}, { resetAt: nowSec + 60 }]) expect(report(extra)).toEqual([unread]);
    expect(usageReport({ online: false, lastSeenAt: null, sessions: [], usage: [row({ resetAt: nowSec - 3_600 })] }, NOW).agents).toEqual([]);
  });

  it("[TC-PDAUTO-626] say neither of a budget whose windows have reset since the host last reported: that was read, and not known to be unread", () => {
    const row = agentUsageSchema.parse({ provider: "codex", processes: 0, ts: nowSec - 600, windows: [{ key: "weekly", usedPct: 98, remainingPct: 2, resetsAt: nowSec - 60 }] });
    const [agent] = usageReport({ online: true, lastSeenAt: null, sessions: [], usage: [row] }, NOW).agents;
    expect(agent).toEqual({ provider: "codex", processes: 0, reportedAt: new Date((nowSec - 600) * 1000).toISOString(), windows: [] });
  });
});

function point(minutesAgo: number, cpu: number | null): MetricPoint {
  return { ts: new Date(NOW - minutesAgo * 60_000), cpuPct: cpu, memPct: 50, diskPct: 70, swapPct: 0 };
}

describe("[TC-PDMCP-073] metrics", () => {
  it("summarise in percent and count the gaps", () => {
    // An hour at 30 s steps, sampled only in the last ten minutes: the host was off before.
    const samples = [point(10, 20), point(5, 80), point(1, 30)];
    const report = metricsReport(buildSeries(samples, { now: new Date(NOW), windowSec: 3_600, stepSec: 30 }), false);
    expect(report).toMatchObject({
      windowSec: 3_600,
      stepSec: 30,
      steps: 121,
      samples: 3,
      unit: "percent",
      cpu: { latest: 30, min: 20, max: 80, avg: 43.3 },
      memory: { latest: 50, min: 50, max: 50, avg: 50 },
    });
    expect(report.latestAt).toBe(new Date(NOW - 60_000).toISOString());
    expect(report.series).toBeUndefined();
  });

  it("answer an empty window with nulls, not zeros", () => {
    const report = metricsReport(buildSeries([], { now: new Date(NOW), windowSec: 600, stepSec: 30 }), false);
    expect(report.samples).toBe(0);
    expect(report.latestAt).toBeNull();
    expect(report.cpu).toEqual({ latest: null, min: null, max: null, avg: null });
  });

  it("keep a full day small: the old answer was about 150 KB", () => {
    const samples = Array.from({ length: 2_880 }, (_, index) => point(index / 2, (index % 100) + 0.5));
    const series = buildSeries(samples, { now: new Date(NOW), windowSec: 86_400, stepSec: 30 });
    expect(series.t.length).toBe(2_881);

    const summary = metricsReport(series, false);
    expect(JSON.stringify(summary, null, 2).length).toBeLessThan(1_500);

    const withSeries = metricsReport(series, true);
    expect(withSeries.series).toHaveLength(120);
    expect(withSeries.series?.[0]?.at).toBe(new Date(series.t[0]! * 1000).toISOString());
    expect(JSON.stringify(withSeries, null, 2).length).toBeLessThan(25_000);
  });
});

function enrollment(status: AgentEnrollmentView["status"]): AgentEnrollmentView {
  return {
    id: "e1",
    hostId: "h1",
    status,
    expiresAt: "2026-12-01T06:15:00.000Z",
    expiresInSec: 0,
    consumedAt: status === "consumed" ? "2026-12-01T06:02:00.000Z" : null,
    consumedIp: status === "consumed" ? "192.0.2.10" : null,
    revokedAt: status === "revoked" ? "2026-12-01T06:03:00.000Z" : null,
    tokenId: status === "consumed" ? "t1" : null,
    createdAt: "2026-12-01T06:00:00.000Z",
  };
}

describe("[TC-PDMCP-073] enrollment status", () => {
  it("says none, never null, when no code was made", () => {
    const report = enrollmentReport(null);
    expect(report.status).toBe("none");
    expect(report.note).toContain("host_install_command");
  });

  it("points a redeemed code at the agent's connection, not the code", () => {
    const report = enrollmentReport(enrollment("consumed"));
    expect(report).toMatchObject({ status: "consumed", consumedIp: "192.0.2.10" });
    expect(report.note).toContain("cannot connect");
  });

  it("explains every state", () => {
    for (const status of ["live", "expired", "revoked"] as const) {
      expect(enrollmentReport(enrollment(status)).note.length).toBeGreaterThan(20);
    }
  });
});
