import { describe, expect, it } from "vitest";
import type { WorkflowApprovalView, WorkflowRunView } from "#lib/workflows/types.js";
import type { ShellHostRow } from "../host-rows.svelte";
import type { HostView } from "../types";
import { hostIssues, hostKpi, needsYou, needsYouCount, sessionGroups, overviewSessions, recentRuns, runKpi } from "./overview-model";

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
    // Most urgent first, the unreadable (offline) one last.
    expect(sessions.map((session) => session.name)).toEqual(["agent", "train", "spare", "old"]);
    expect(overviewSessions(rows, "attention", NOW).map((session) => session.name)).toEqual(["agent"]);
  });

  it("[TC-PDWEB-105] lists only what is blocked on a person: approvals first, then waiting sessions", () => {
    const approval = { stepId: "s1", runId: "r1", workflowName: "Deploy" } as never;
    const items = needsYou([approval], overviewSessions(rows, "", NOW));
    // The offline host and the agent update are not blocked on anyone (2026-12 review, e).
    expect(items.map((item) => item.key)).toEqual(["approval:s1", `session:build:tmux:agent`]);
    expect(needsYouCount(rows, [approval], NOW)).toBe(2);
    expect(needsYouCount(rows, [], NOW)).toBe(needsYou([], overviewSessions(rows, "", NOW)).length);
  });

  it("[TC-PDWEB-105] keeps hosts that want looking at apart, and a running update out", () => {
    const issues = hostIssues(rows);
    expect(issues.map((issue) => issue.key)).toEqual(["offline:gpu", "update:ci"]);
    expect(issues[1]).toMatchObject({ kind: "update", urgent: true, label: "Incompatible — update to 1.2.0" });
  });

  it("[TC-PDWEB-106] groups the rest by phase, the most recent first", () => {
    const groups = sessionGroups(overviewSessions(rows, "", NOW));
    expect(Object.fromEntries(Object.entries(groups).map(([phase, list]) => [phase, list.length]))).toMatchObject({ working: expect.any(Number), done: expect.any(Number), idle: expect.any(Number) });
    for (const list of [groups.working, groups.done]) {
      const ages = list.map((session) => session.activity?.age.ageMs ?? 0);
      expect(ages).toEqual([...ages].sort((a, b) => a - b));
    }
    expect([...groups.working, ...groups.done, ...groups.idle].some((session) => session.activity?.tone === "attention")).toBe(false);
  });

  it("summarises runs: active ones, and the last day by outcome", () => {
    const runs = [run("a", "running", 5 * 60_000, null), run("b", "succeeded", 60 * 60_000), run("c", "failed", 2 * 60 * 60_000), run("d", "succeeded", 30 * 60 * 60_000)];
    expect(runKpi(runs, NOW, 50)).toEqual({ active: 1, day: { total: 3, succeeded: 1, failed: 1 }, truncated: false });
    // A full page that is all inside the day may hide more: say so instead of a firm number.
    expect(runKpi(runs.slice(0, 3), NOW, 3).truncated).toBe(true);
    expect(recentRuns([runs[1]!, runs[0]!, runs[2]!], 2).map((r) => r.id)).toEqual(["a", "b"]);
  });
});
