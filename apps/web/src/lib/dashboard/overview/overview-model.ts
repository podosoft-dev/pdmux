/**
 * What the overview dashboard (`/`) says, as plain data: counts for the KPI row, the list of
 * things waiting for a person, the session table and the run summary. Pure, so the wording
 * and the screens stay thin and every number here has a test.
 *
 * Inputs are what the shell already holds — the host rows the column draws, the pending
 * approvals and the recent runs — so the dashboard can never disagree with the column.
 */
import type { RelativeAge } from "@pdmux/core";
import type { WorkflowApprovalView, WorkflowRunStatus, WorkflowRunView } from "#lib/workflows/types.js";
import type { ShellHostRow } from "../host-rows.svelte";
import { managedSessions, type ManagedSession, type SessionStatusFilter } from "../session-manager";

export interface HostKpi {
  total: number;
  online: number;
  offline: number;
}

/** `unknown` (switched off, or nobody asking) is neither online nor offline: it is not reported as down. */
export function hostKpi(rows: readonly ShellHostRow[]): HostKpi {
  return {
    total: rows.length,
    online: rows.filter((row) => (row.host.state ?? "online") === "online").length,
    offline: rows.filter((row) => row.host.state === "offline").length,
  };
}

export interface TerminalKpi {
  total: number;
  working: number;
  attention: number;
  free: number;
}

export function terminalKpi(sessions: readonly ManagedSession[]): TerminalKpi {
  const tone = (wanted: string): number => sessions.filter((session) => session.activity?.tone === wanted).length;
  return { total: sessions.length, working: tone("working"), attention: tone("attention"), free: tone("free") };
}

/** Every session the fleet reports, most urgent first (the session manager's order), then by host and name. */
export function overviewSessions(rows: readonly ShellHostRow[], status: SessionStatusFilter, now: number): ManagedSession[] {
  return managedSessions(rows.map((row) => row.view), "", status, now).sort(
    (a, b) => a.statusRank - b.statusRank || a.hostName.localeCompare(b.hostName) || a.name.localeCompare(b.name),
  );
}

export type NeedsYouItem =
  | { kind: "approval"; key: string; approval: WorkflowApprovalView }
  | { kind: "session"; key: string; session: ManagedSession; age: RelativeAge | null }
  | { kind: "offline"; key: string; hostId: string; hostName: string; lastSeenAt: string | null }
  | { kind: "update"; key: string; hostId: string; hostName: string; label: string; urgent: boolean };

/**
 * What is waiting for a person, in the order it costs to leave it: a workflow blocked on an
 * answer, a program blocked on input, a host that stopped answering, an agent to update.
 * A busy update is not here: somebody already acted on it.
 */
export function needsYou(rows: readonly ShellHostRow[], approvals: readonly WorkflowApprovalView[], sessions: readonly ManagedSession[]): NeedsYouItem[] {
  const items: NeedsYouItem[] = approvals.map((approval) => ({ kind: "approval", key: `approval:${approval.stepId}`, approval }));
  for (const session of sessions) {
    if (session.activity?.tone !== "attention") continue;
    items.push({ kind: "session", key: `session:${session.key}`, session, age: session.activity.age.known ? session.activity.age : null });
  }
  for (const row of rows) {
    if (row.host.state === "offline") items.push({ kind: "offline", key: `offline:${row.host.id}`, hostId: row.host.id, hostName: row.host.name, lastSeenAt: row.view.lastSeenAt });
  }
  for (const row of rows) {
    const update = row.host.update;
    if (update && update.kind !== "busy") {
      items.push({ kind: "update", key: `update:${row.host.id}`, hostId: row.host.id, hostName: row.host.name, label: update.label, urgent: update.kind === "urgent" });
    }
  }
  return items;
}

/**
 * How many things need a person: the one number the rail's Home badge, the phone's Home tab and
 * the home page's "needs you" all show. It is `needsYou()`'s length, so the three cannot disagree
 * (2026-12 review: the home page said 25 while the rail counted only approvals and waiting
 * sessions and drew nothing).
 */
export function needsYouCount(rows: readonly ShellHostRow[], approvals: readonly WorkflowApprovalView[], now: number): number {
  return needsYou(rows, approvals, overviewSessions(rows, "", now)).length;
}

const ACTIVE: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention"];
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RunKpi {
  /** Runs not finished yet, a paused one included. */
  active: number;
  /** Runs finished or started in the last 24 hours, by outcome. */
  day: { total: number; succeeded: number; failed: number };
  /** The fetch was full: there may be more runs in the day than were counted. */
  truncated: boolean;
}

export function runKpi(runs: readonly WorkflowRunView[], now: number, limit: number): RunKpi {
  const inDay = runs.filter((run) => now - Date.parse(run.createdAt) <= DAY_MS);
  return {
    active: runs.filter((run) => ACTIVE.includes(run.status)).length,
    day: {
      total: inDay.length,
      succeeded: inDay.filter((run) => run.status === "succeeded").length,
      failed: inDay.filter((run) => run.status === "failed").length,
    },
    truncated: runs.length >= limit && inDay.length === runs.length,
  };
}

/** The runs card: what is still going first, then the latest, `count` in all. */
export function recentRuns(runs: readonly WorkflowRunView[], count: number): WorkflowRunView[] {
  const active = runs.filter((run) => ACTIVE.includes(run.status));
  const done = runs.filter((run) => !ACTIVE.includes(run.status));
  return [...active, ...done].slice(0, count);
}

/** How long a run took, or has taken so far; null before it starts. */
export function runDurationMs(run: WorkflowRunView, now: number): number | null {
  if (!run.startedAt) return null;
  const end = run.finishedAt ? Date.parse(run.finishedAt) : now;
  return Math.max(0, end - Date.parse(run.startedAt));
}
