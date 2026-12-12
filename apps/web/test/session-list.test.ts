import { describe, expect, it } from "vitest";
import type { ActivityView, TerminalSlot } from "@pdmux/core";
import { foldNeverConnected, sessionListGroups } from "../src/lib/dashboard/session-list";
import type { ManagedSession } from "../src/lib/dashboard/session-manager";

function session(hostId: string, name: string, tone: ActivityView["tone"] | null = null, ageMs = 0): ManagedSession {
  const slot: TerminalSlot = { id: `${hostId}:${name}`, hostId, kind: "attach", session: name, backend: "native", sessionId: `${hostId}-${name}` };
  const activity: ActivityView | null = tone
    ? { tone, state: tone, program: null, ai: false, model: null, effort: null, age: { known: true, ageMs, unit: "minute", value: Math.round(ageMs / 60_000), stale: false } as ActivityView["age"] }
    : null;
  return { key: slot.id, hostId, hostName: hostId, name, backend: "native", attached: 0, online: true, slot, activity, statusRank: 0 };
}

const cell = (s: ManagedSession, id: string): TerminalSlot => ({ ...s.slot, id });

describe("[TC-PDWEB-080] the list column's groups", () => {
  const rows = [{ id: "b" }, { id: "a" }];
  const sessions = [session("a", "deploy", "working"), session("a", "issues", "attention", 60_000), session("b", "zeta"), session("b", "alpha"), session("b", "later", "attention", 600_000)];

  it("puts the sessions that need a person first, oldest wait first, and takes them out of their host", () => {
    const groups = sessionListGroups(rows, (row) => row.id, sessions, { slots: [], focusId: null });
    expect(groups.attention.map((s) => s.name)).toEqual(["later", "issues"]);
    expect(groups.hosts.map((h) => h.hostId)).toEqual(["b", "a"]);
    expect(groups.hosts.map((h) => h.sessions.map((s) => s.name))).toEqual([["alpha", "zeta"], ["deploy"]]);
  });

  it("selects only the focused pane's session, and numbers every session on the grid", () => {
    const [deploy, issues] = [sessions[0]!, sessions[1]!];
    const groups = sessionListGroups(rows, (row) => row.id, sessions, { slots: [cell(issues, "p1"), cell(deploy, "p2"), null], focusId: "p2" });
    const all = [...groups.attention, ...groups.hosts.flatMap((h) => h.sessions)];
    expect(all.filter((s) => s.selected).map((s) => s.name)).toEqual(["deploy"]);
    expect(Object.fromEntries(all.filter((s) => s.pane).map((s) => [s.name, s.pane]))).toEqual({ issues: 1, deploy: 2 });
  });

  it("selects nothing while no pane is focused or the focused pane is empty", () => {
    const deploy = sessions[0]!;
    for (const layout of [{ slots: [cell(deploy, "p1")], focusId: null }, { slots: [null, cell(deploy, "p2")], focusId: "gone" }]) {
      const groups = sessionListGroups(rows, (row) => row.id, sessions, layout);
      expect([...groups.attention, ...groups.hosts.flatMap((h) => h.sessions)].some((s) => s.selected)).toBe(false);
    }
  });
});

describe("foldNeverConnected", () => {
  const group = (id: string, never: boolean, sessions: number) => ({ id, never, sessions: Array.from({ length: sessions }, () => ({})) });
  it("folds the never-connected hosts with no sessions and keeps the order of the rest", () => {
    const groups = [group("a", true, 0), group("b", false, 2), group("c", true, 0), group("d", false, 0)];
    const { shown, folded } = foldNeverConnected(groups, (item) => item.never);
    expect(shown.map((item) => item.id)).toEqual(["b", "d"]);
    expect(folded.map((item) => item.id)).toEqual(["a", "c"]);
  });
  it("keeps a host with sessions on its own row whatever it reports", () => {
    const { shown, folded } = foldNeverConnected([group("a", true, 1)], (item) => item.never);
    expect(shown).toHaveLength(1);
    expect(folded).toHaveLength(0);
  });
});
