import { describe, expect, it } from "vitest";
import { managedSessions } from "./session-manager";
import type { HostView } from "./types";

describe("[TC-PDUI-237] session management list", () => {
  it("includes unviewed sessions across hosts and separates native and legacy identities", () => {
    const hosts = [
      { id: "one", label: "Build host", enabled: true, online: true, connected: true, sessions: [{ name: "same", backend: "native", sessionId: "uuid", attached: 0 }, { name: "same", attached: 2 }] },
      { id: "two", label: "Offline host", enabled: true, online: false, connected: false, sessions: [{ name: "same", backend: "native", sessionId: "uuid", attached: 0 }] },
    ] as HostView[];
    const rows = managedSessions(hosts);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map(row => row.key)).size).toBe(3);
    expect(rows[0]).toMatchObject({ attached: 0, online: true, backend: "native", slot: { sessionId: "uuid", session: "same", hostId: "one" } });
    expect(rows[1]).toMatchObject({ attached: 2, backend: "tmux" });
    expect(rows[2]?.online).toBe(false);
    expect(managedSessions(hosts, " BUILD ")).toHaveLength(2);
    expect(managedSessions(hosts, "missing")).toEqual([]);
  });
});

describe("[TC-PDAUTO-012] session status in the session manager", () => {
  const NOW = 1_800_000_000_000;
  const hosts = [
    { id: "one", label: "Build host", enabled: true, online: true, connected: true, sessions: [
      { name: "work", attached: 1, activity: { state: "waiting", profile: "claude", model: "Opus 5.5" } },
      { name: "spare", attached: 0, activity: { state: "shell" } },
      { name: "edit", attached: 0, activity: { state: "program", program: "vim" } },
      { name: "old", attached: 0 },
    ] },
    { id: "two", label: "Offline host", enabled: true, online: false, connected: false, sessions: [{ name: "gone", attached: 0, activity: { state: "shell" } }] },
  ] as HostView[];

  it("describes each session, ranks who needs a person first, and does not vouch for an offline host", () => {
    const rows = managedSessions(hosts, "", "", NOW);
    expect(rows.map(row => [row.name, row.activity?.tone ?? null, row.statusRank])).toEqual([
      ["work", "attention", 0], ["spare", "free", 6], ["edit", "program", 5], ["old", null, 7], ["gone", null, 7],
    ]);
    expect(rows[0]?.activity).toMatchObject({ program: "Claude", model: "Opus 5.5" });
  });

  it.each([["3 minutes behind", 180], ["3 minutes ahead", -180]])("[TC-PDAUTO-556] tells how long a session has waited by its host's clock, %s", (_name, behind) => {
    const reportedAt = NOW / 1000 - behind;
    const waiting = { ...hosts[0], reportedAt, sessions: [{ name: "work", attached: 0, activity: { state: "waiting", profile: "claude", since: reportedAt - 240 } }] } as unknown as HostView;
    expect(managedSessions([waiting], "", "", NOW)[0]?.activity?.age).toMatchObject({ known: true, unit: "minute", value: 4 });
  });

  it("finds the empty shells, and only on hosts that can take work", () => {
    expect(managedSessions(hosts, "", "free", NOW).map(row => row.name)).toEqual(["spare"]);
    expect(managedSessions(hosts, "", "attention", NOW).map(row => row.name)).toEqual(["work"]);
    expect(managedSessions(hosts, "build", "working", NOW)).toEqual([]);
  });
});

describe("[TC-PDHOST-045] a desktop-shared host reached by its own agent keeps its sessions live", () => {
  const sessions = [{ name: "main", attached: 0, activity: { state: "shell" } }];
  const host = (origin: { readOnly: boolean; direct: boolean }) =>
    ({ id: "mac", label: "Studio Mac", enabled: true, online: true, connected: true, origin: { kind: "desktop" as const, ...origin }, sessions }) as never;
  it("is online when readOnly only means the desktop app is away, and offline when nothing reaches it", () => {
    expect(managedSessions([host({ readOnly: true, direct: true })])[0]?.online).toBe(true);
    expect(managedSessions([host({ readOnly: true, direct: false })])[0]?.online).toBe(false);
  });
});

describe("[TC-PDCOORD-181] a session in which nothing goes on", () => {
  const NOW = 1_800_000_000_000;
  const host = (sessions: unknown[], more: object = {}) => ({ id: "one", label: "Build host", enabled: true, online: true, connected: true, sessions, ...more }) as unknown as HostView;
  const resting = (activity: unknown, more: object = {}): boolean | undefined => managedSessions([host([{ name: "w", attached: 0, activity }], more)], "", "", NOW)[0]?.resting;

  it("is an idle CLI whose subagents are done, a shell or another program, as the server's notice has it", () => {
    for (const activity of [{ state: "idle" }, { state: "idle", background: { agents: 0, others: 3 } }, { state: "shell" }, { state: "program", program: "vim" }]) expect(resting(activity)).toBe(true);
    for (const activity of [{ state: "busy" }, { state: "waiting" }, { state: "draft" }, { state: "idle", background: { agents: 1, others: 0 } }, { state: "a-newer-state" }, undefined]) expect(resting(activity)).toBe(false);
  });

  it("is not claimed of a host that does not answer", () => {
    expect(resting({ state: "idle" }, { connected: false })).toBe(false);
  });
});
