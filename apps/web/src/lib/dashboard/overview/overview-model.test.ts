import { describe, expect, it } from "vitest";
import type { WorkflowApprovalView, WorkflowRunView } from "#lib/workflows/types.js";
import type { ShellHostRow } from "../host-rows.svelte";
import type { HostView } from "../types";
import { hostKpi, needsYou, needsYouCount, overviewSessions, recentRuns, runDurationMs, runKpi, terminalKpi } from "./overview-model";

const NOW = 1_800_000_000_000;
const seconds = (ms: number): number => Math.floor(ms / 1000);

function row(id: string, state: "online" | "offline" | "unknown", sessions: HostView["sessions"] = [], update: ShellHostRow["host"]["update"] = null): ShellHostRow {
  const online = state === "online";
  const view = { id, label: id, enabled: state !== "unknown", online, connected: online, lastSeenAt: online ? null : "2026-12-09T00:00:00Z", sessions } as HostView;
  return { view, host: { id, name: id, state, update }, agents: [], resources: {}, history: null, services: [], prefs: {}, collapsed: true, panes: [], activity: null } as unknown as ShellHostRow;
}

const ai = (state: string, since = seconds(NOW) - 600) => ({ state, source: "hook", profile: "claude", since });
const shell = { state: "shell", source: "screen" };

function run(id: string, status: WorkflowRunView["status"], createdAgoMs: number, durationMs: number | null = 60_000): WorkflowRunView {
  const created = new Date(NOW - createdAgoMs).toISOString();
  return {
    id, workflowId: "w", workflowName: "Nightly", version: 1, revision: 1, status, trigger: "manual", code: null, message: null,
    ownerId: "u", ownerName: "Owner", startedByName: null, createdAt: created, startedAt: created,
    finishedAt: durationMs === null ? null : new Date(NOW - createdAgoMs + durationMs).toISOString(),
  } as WorkflowRunView;
}

describe("[TC-PDWEB-063] the overview dashboard's numbers", () => {
  const rows = [
    row("build", "online", [
      { name: "agent", attached: 0, windows: 1, activity: ai("waiting") },
      { name: "train", attached: 1, windows: 1, activity: ai("busy") },
      { name: "spare", attached: 0, windows: 1, activity: shell },
    ]),
    row("gpu", "offline", [{ name: "old", attached: 0, windows: 1, activity: ai("waiting") }]),
    row("lab", "unknown"),
    row("ci", "online", [], { kind: "urgent", label: "Incompatible — update to 1.2.0", short: "Incompatible" }),
    row("db", "online", [], { kind: "busy", label: "Updating", short: "Updating" }),
  ];

  it("counts hosts without reporting a host nobody asks as down", () => {
    expect(hostKpi(rows)).toEqual({ total: 5, online: 3, offline: 1 });
  });

  it("counts sessions by what they are doing, and an offline host's last report as nothing", () => {
    const sessions = overviewSessions(rows, "", NOW);
    expect(terminalKpi(sessions)).toEqual({ total: 4, working: 1, attention: 1, free: 1 });
    // Most urgent first, the unreadable (offline) one last.
    expect(sessions.map((session) => session.name)).toEqual(["agent", "train", "spare", "old"]);
    expect(overviewSessions(rows, "attention", NOW).map((session) => session.name)).toEqual(["agent"]);
  });

  it("lists what waits for a person, approvals first and a running update not at all", () => {
    const approval = { stepId: "s1", runId: "r1", workflowName: "Deploy", title: "Ship it?" } as WorkflowApprovalView;
    const items = needsYou(rows, [approval], overviewSessions(rows, "", NOW));
    expect(items.map((item) => item.key)).toEqual(["approval:s1", `session:build:tmux:agent`, "offline:gpu", "update:ci"]);
    const session = items[1];
    expect(session?.kind === "session" && session.age?.value).toBe(10);
    expect(items[3]).toMatchObject({ kind: "update", urgent: true, label: "Incompatible — update to 1.2.0" });
  });

  it("[TC-PDWEB-087] gives the rail and the phone's tab the same number as the list", () => {
    const approval = { stepId: "s1", runId: "r1", workflowName: "Deploy", title: "Ship it?" } as WorkflowApprovalView;
    expect(needsYouCount(rows, [approval], NOW)).toBe(4);
    expect(needsYouCount(rows, [], NOW)).toBe(needsYou(rows, [], overviewSessions(rows, "", NOW)).length);
  });

  it("summarises runs: active ones, and the last day by outcome", () => {
    const runs = [run("a", "running", 5 * 60_000, null), run("b", "succeeded", 60 * 60_000), run("c", "failed", 2 * 60 * 60_000), run("d", "succeeded", 30 * 60 * 60_000)];
    expect(runKpi(runs, NOW, 50)).toEqual({ active: 1, day: { total: 3, succeeded: 1, failed: 1 }, truncated: false });
    // A full page that is all inside the day may hide more: say so instead of a firm number.
    expect(runKpi(runs.slice(0, 3), NOW, 3).truncated).toBe(true);
    expect(recentRuns([runs[1]!, runs[0]!, runs[2]!], 2).map((r) => r.id)).toEqual(["a", "b"]);
    expect(runDurationMs(runs[0]!, NOW)).toBe(5 * 60_000);
    expect(runDurationMs(runs[1]!, NOW)).toBe(60_000);
  });
});
