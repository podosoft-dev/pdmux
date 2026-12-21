import type {
  AgentBudget,
  EnrollmentStatusReport,
  HostMetricsReport,
  HostSessionsReport,
  HostUsageReport,
  MetricStats,
  SessionActivityBrief,
  SessionSwitches,
} from "@pdmux/mcp";
import type { MuxActivity } from "@pdmux/protocol";
import { agentRow, liveUsage } from "@pdmux/core";

import type { AgentEnrollmentView } from "../agents/agent-enrollments.service";
import type { HostView } from "../hosts/host-view";
import type { HostSessionAutomation } from "../terminal/session-renames";
import type { MetricSeries } from "../metrics/metric-series";

/**
 * What the MCP read tools answer, shaped for a model to read rather than a chart.
 *
 * ⚠ BOTH GATEWAYS (host key and fleet token) GO THROUGH THESE, so a rule learned once
 * holds for both. The rules came from the dashboard, which had them, and the tools,
 * which did not:
 *  - a host that is not live reports nothing. Its sessions and budgets are the last
 *    heartbeat, kept after the agent went away (`liveUsage` in core is the one rule).
 *  - a budget window whose reset has passed is left out, and a budget with every one of them reset says so (`agentRow` in core).
 *  - metrics are a summary with units, not the sparkline's aligned arrays: a day of
 *    those was 2,881 points per metric, about 150 KB of JSON for one question.
 */

type HostRow = Pick<HostView, "online" | "lastSeenAt" | "sessions" | "usage">;

function offlineNote(row: HostRow | undefined, what: string): string {
  const seen = row?.lastSeenAt ? `last seen ${row.lastSeenAt}` : "never connected";
  return `The host is not online (${seen}), so its ${what} are not known now. The last report is not shown because it would read as current.`;
}

export function sessionsReport(row: HostRow | undefined): HostSessionsReport {
  const online = row?.online ?? false;
  const lastSeenAt = row?.lastSeenAt ?? null;
  if (!online) return { online, lastSeenAt, sessions: [], note: offlineNote(row, "sessions") };
  return {
    online,
    lastSeenAt,
    sessions: (row?.sessions ?? []).map((session) => ({
      name: session.name,
      ...(session.backend ? { backend: session.backend } : {}),
      attached: session.attached,
      windows: session.windows,
      ...(session.previousNames?.length ? { previousNames: session.previousNames } : {}),
      ...(session.sessionId ? { sessionId: session.sessionId } : {}),
      ...(session.tmuxId ? { tmuxId: session.tmuxId } : {}),
      ...(session.activity ? { activity: activityBrief(session.activity) } : {}),
      ...(session.automation ? { automation: { ...sessionSwitches(session.automation), leased: session.automation.lease !== null } } : {}),
    })),
  };
}

/** How the two switches stand and where each comes from, as `session_automation_set` answers too. */
export function sessionSwitches({ enabled, enabledFrom, wakeOnNotes, wakeOnNotesFrom }: HostSessionAutomation): SessionSwitches {
  return { enabled, enabledFrom, wakeOnNotes, wakeOnNotesFrom };
}

/** The part of a session's activity a model acts on; the timestamps stay on the dashboard. */
export function activityBrief(activity: MuxActivity): SessionActivityBrief {
  return {
    state: activity.state,
    ...(activity.profile ? { profile: activity.profile } : {}),
    ...(activity.program ? { program: activity.program } : {}),
    ...(activity.model ? { model: activity.model } : {}),
    ...(activity.effort ? { effort: activity.effort } : {}),
    ...(activity.background ? { background: activity.background } : {}),
  };
}

function iso(epochSec: number | null | undefined): string | null {
  return typeof epochSec === "number" && Number.isFinite(epochSec) && epochSec > 0
    ? new Date(epochSec * 1000).toISOString()
    : null;
}

export function usageReport(row: HostRow | undefined, now: number): HostUsageReport {
  const online = row?.online ?? false;
  const lastSeenAt = row?.lastSeenAt ?? null;
  const agents: AgentBudget[] = liveUsage(row?.usage, online).map((input) => {
    const shaped = agentRow(input, now);
    const resets = new Map((input.windows ?? []).map((window) => [window.key, window.resetsAt]));
    const allResetAt = iso(shaped.reset?.at);
    return {
      provider: shaped.provider,
      processes: shaped.processes,
      reportedAt: iso(shaped.ts),
      windows: shaped.windows.map((window) => ({
        key: window.key,
        label: window.label,
        usedPct: window.usedPct,
        remainingPct: window.remainingPct,
        resetsAt: iso(resets.get(window.key)),
      })),
      ...(allResetAt ? { allResetAt } : {}),
    };
  });
  return online ? { online, lastSeenAt, agents } : { online, lastSeenAt, agents, note: offlineNote(row, "coding CLIs and budgets") };
}

const SERIES_POINTS = 120;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function stats(values: (number | null)[]): MetricStats {
  const measured = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (measured.length === 0) return { latest: null, min: null, max: null, avg: null };
  let latest: number | null = null;
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (typeof value === "number" && Number.isFinite(value)) {
      latest = value;
      break;
    }
  }
  const sum = measured.reduce((total, value) => total + value, 0);
  return {
    latest: latest === null ? null : round1(latest),
    min: round1(Math.min(...measured)),
    max: round1(Math.max(...measured)),
    avg: round1(sum / measured.length),
  };
}

function bucketAverage(values: (number | null)[], from: number, to: number): number | null {
  let sum = 0;
  let count = 0;
  for (let index = from; index < to; index += 1) {
    const value = values[index];
    if (typeof value === "number" && Number.isFinite(value)) {
      sum += value;
      count += 1;
    }
  }
  return count ? round1(sum / count) : null;
}

export function metricsReport(series: MetricSeries, includeSeries: boolean): HostMetricsReport {
  const steps = series.t.length;
  let samples = 0;
  let latestIndex = -1;
  for (let index = 0; index < steps; index += 1) {
    const measured = [series.cpu, series.mem, series.swap, series.disk].some((metric) => typeof metric[index] === "number");
    if (measured) {
      samples += 1;
      latestIndex = index;
    }
  }
  const report: HostMetricsReport = {
    windowSec: series.window,
    stepSec: series.step,
    samples,
    steps,
    latestAt: latestIndex >= 0 ? iso(series.t[latestIndex]) : null,
    unit: "percent",
    cpu: stats(series.cpu),
    memory: stats(series.mem),
    swap: stats(series.swap),
    disk: stats(series.disk),
  };
  if (!includeSeries) return report;
  const buckets = Math.min(SERIES_POINTS, steps);
  const points: NonNullable<HostMetricsReport["series"]> = [];
  for (let bucket = 0; bucket < buckets; bucket += 1) {
    const from = Math.floor((bucket * steps) / buckets);
    const to = Math.max(from + 1, Math.floor(((bucket + 1) * steps) / buckets));
    points.push({
      at: iso(series.t[from]) ?? "",
      cpu: bucketAverage(series.cpu, from, to),
      memory: bucketAverage(series.mem, from, to),
      swap: bucketAverage(series.swap, from, to),
      disk: bucketAverage(series.disk, from, to),
    });
  }
  return { ...report, series: points };
}

const ENROLLMENT_NOTES: Record<EnrollmentStatusReport["status"], string> = {
  none: "No enrollment code was ever made for this host. Make one with host_install_command.",
  live: "A code is live and unused: the installer has not reached pdmux with it yet. Check that the install command ran on the machine and that the machine can reach pdmux.",
  expired: "The newest code expired unused: the installer never redeemed it in time. Make a new one and run it promptly.",
  consumed:
    "The newest code was redeemed (consumedAt, consumedIp): the installer reached pdmux and got its token. If the host is still not online, the agent cannot connect; look at the machine (agent service, network), not the code.",
  revoked: "The newest code was revoked before it was used. Make a new one.",
};

/** The newest code whatever its state, or `none`; never `null` (which a tool printed as "done"). */
export function enrollmentReport(view: AgentEnrollmentView | null): EnrollmentStatusReport {
  if (!view) {
    return {
      status: "none",
      createdAt: null,
      expiresAt: null,
      consumedAt: null,
      consumedIp: null,
      revokedAt: null,
      note: ENROLLMENT_NOTES.none,
    };
  }
  return {
    status: view.status,
    createdAt: view.createdAt,
    expiresAt: view.expiresAt,
    consumedAt: view.consumedAt,
    consumedIp: view.consumedIp,
    revokedAt: view.revokedAt,
    note: ENROLLMENT_NOTES[view.status],
  };
}
