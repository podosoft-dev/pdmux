import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "bun:test";
import type { MuxActivity } from "@pdmux/protocol";

import type { HostView } from "../hosts/host-view";
import type { HostSession } from "../terminal/session-renames";
import { hostAiFacts } from "../hosts/host-ai-facts";
import { cleanEngineRuns, ORG, OWNER, type Json } from "./engine-run.fixture";
import { fleet, MINUTE, type Fleet } from "./pick-fleet.fixture";
import { hostsInReach, PickLook, SKIPPED_HOSTS_MAX, SKIPPED_NAME_MAX, SKIPPED_SESSIONS_MAX, type SkippedHost, type SkippedOutput } from "./pick-look";
import { runForSharedReader } from "./run-redaction";
import { WorkflowStep } from "./workflow.entity";

/** What a `session.pick` says of the hosts and sessions it did not take, and to whom. */

afterEach(cleanEngineRuns);

const skippedOf = (output: Json | null): Array<[string, string, ...string[]]> =>
  ((output as SkippedOutput | null)?.skipped ?? []).map(({ hostId, reason, sessions }) => [hostId, reason, ...sessions.map((one) => `${one.name} ${one.reason} ${one.state}`)]);

const doing = (activity: Partial<MuxActivity>): Partial<HostSession> => ({ activity: { source: "hook", ...activity } as MuxActivity });
const switched = (automation: object): HostSession["automation"] => ({ enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "organization", pending: null, lease: null, ...automation }) as HostSession["automation"];

/** Writes of a pick's output and changes told to the open pages, from here on. */
function watched(at: Fleet): { outputs: unknown[]; told: number } {
  const steps = at.f.db.getRepository(WorkflowStep);
  const seen: { outputs: unknown[]; told: number } = { outputs: [], told: 0 };
  const update = steps.update.bind(steps);
  steps.update = async (criteria, patch) => {
    if ("output" in patch) seen.outputs.push(patch.output);
    return update(criteria, patch);
  };
  at.f.engine.onChange(() => { seen.told += 1; });
  return seen;
}

describe("[TC-PDAUTO-606] a pick says which hosts it did not take, and why", () => {
  it("[TC-PDAUTO-606] a reason for each host in its reach, and nothing of the others", async () => {
    const at = await fleet({ away: ["w1"], off: ["w1"], bare: ["w1"], none: [], taken: ["w1"], later: ["w1"], outside: ["w1"] });
    for (const id of ["away", "off", "bare", "none", "taken", "later"]) at.views[id] = { tags: ["build"] };
    Object.assign(at.views.away!, { online: false });
    Object.assign(at.views.off!, { enabled: false, online: false });
    at.f.engine.setPorts({ programsOf: (hostId) => (hostId === "bare" ? ["codex"] : hostId === "later" ? null : ["claude"]) });
    const { output } = await at.pick(await at.start(await at.workflow({ program: "claude", tags: ["build"] })));
    expect(output?.hostId).toBe("taken");
    expect(skippedOf(output)).toEqual([["away", "offline"], ["off", "disabled"], ["bare", "program-missing"], ["none", "no-session"], ["later", "behind"]]);
    expect(output).not.toHaveProperty("skippedMore");
  });

  it("[TC-PDAUTO-606] a reason for each session, the one that keeps it from being free", async () => {
    const at = await fleet({ h1: ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8"] });
    const idle = doing({ state: "idle", profile: "claude" });
    Object.assign(at.sessions, {
      "h1/w1": { ...idle, automation: switched({ enabled: false }) },
      "h1/w2": { ...idle, automation: switched({ lease: { leaseId: "x", expiresAt: "", intervenedAt: null, intervenedBy: null } }) },
      "h1/w3": { ...idle, automation: switched({ pending: { id: "d" } }) },
      "h1/w4": doing({ state: "program" }),
      "h1/w5": { activity: undefined },
      "h1/w6": doing({ state: "idle", profile: "claude", background: { agents: 1, others: 0 } as MuxActivity["background"] }),
      "h1/w7": doing({ state: "idle", profile: "codex" }),
      "h1/w8": { ...idle, automation: switched({ enabledFrom: "organization" }) },
    });
    const { status, output } = await at.pick(await at.start(await at.workflow({ want: "idle", program: "claude" })));
    expect(status).toBe("waiting");
    expect(skippedOf(output)).toEqual([["h1", "no-session",
      "w1 automation-off idle", "w2 held idle", "w3 pending idle", "w4 state program", "w5 state null", "w6 background idle", "w7 other-program idle", "w8 not-offered idle"]]);
  });

  it("[TC-PDAUTO-606] that a host keeps its free sessions for people", async () => {
    const at = await fleet({ h1: ["w1", "w2"], h2: ["w1", "w2", "w3"] });
    at.sessions["h1/w2"] = doing({ state: "busy" });
    const { output } = await at.pick(await at.start(await at.workflow({ keepFree: 2 })));
    expect([output?.hostId, skippedOf(output)]).toEqual(["h2", [["h1", "keep-free", "w2 state busy"]]]);
    const hosts = hostsInReach(await at.list(), undefined, { want: "shell", keepFree: 2 }, () => null);
    expect(hosts.map(({ view, reason, free }) => [view.id, reason, free])).toEqual([["h1", "keep-free", 1], ["h2", null, 3]]);
  });

  it("[TC-PDAUTO-606] that another run drives the account there", async () => {
    const at = await fleet({ h1: ["w1", "w2"], h2: ["w1"] });
    at.f.engine.setPorts({ accountOf: (hostId) => (hostId === "h1" ? "work" : null) });
    await at.f.slots.claim([{ resource: "account:claude/work", organizationId: ORG, hostId: "h1", kind: "flow", holderId: randomUUID(), expiresAt: new Date(at.f.clock.now + 60 * MINUTE) }]);
    const { output } = await at.pick(await at.start(await at.workflow({ program: "claude" })));
    expect([output?.hostId, skippedOf(output)]).toEqual(["h2", [["h1", "account-busy"]]]);
  });

  it.each([
    ["SESSION_LEASED", ["h1", "no-session", "w1 taken shell"]],
    ["SESSION_AUTOMATION_OFF", ["h1", "no-session", "w1 automation-off shell"]],
    ["DISPATCH_DISABLED", ["h1", "no-session", "w1 automation-off shell"]],
    ["HOST_DISPATCH_UNSUPPORTED", ["h1", "no-session", "w1 not-offered shell"]],
    ["HOST_OFFLINE", ["h1", "offline"]],
    ["HOST_DISABLED", ["h1", "disabled"]],
  ] as const)("[TC-PDAUTO-606] what it was refused with at the last moment: %s", async (code, skipped) => {
    const at = await fleet({ h1: ["w1"] });
    at.refused.add("h1/w1");
    at.codes.set("h1/w1", code);
    expect(skippedOf((await at.pick(await at.start(await at.workflow({})))).output)).toEqual([[...skipped]]);
  });

  it("[TC-PDAUTO-606] what it saw when it looked again at a session it held, and nothing of one that was gone", async () => {
    const at = await fleet({ h1: ["w1", "w2"] });
    at.busy.add("h1/w1");
    at.during.look = async () => { at.sessions["h1/w2"] = { createdAt: 5 }; };
    const { output } = await at.pick(await at.start(await at.workflow({})));
    expect(skippedOf(output)).toEqual([["h1", "no-session", "w1 state busy"]]);
  });

  it("[TC-PDAUTO-606] so many hosts and sessions, the number of the others, and names cut between characters", () => {
    const named = (name: string): HostSession => ({ name, backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, ...doing({ state: "busy" }), automation: switched({}) }) as HostSession;
    const rocket = `${"x".repeat(SKIPPED_NAME_MAX - 1)}🚀`;
    const names = [`${rocket}yz`, rocket, "a\u0000b\ud83d", ...Array.from({ length: SKIPPED_SESSIONS_MAX }, (_, index) => `s${index}`)];
    const views = Array.from({ length: SKIPPED_HOSTS_MAX + 3 }, (_, index) => ({ id: `h${index}`, label: `${rocket}yz`, online: true, enabled: true, tags: [], sessions: index === 0 ? names.map(named) : [] }) as unknown as HostView);
    const said = new PickLook(hostsInReach(views, undefined, { want: "shell" }, () => null)).skippedOutput(null, null);
    const [first, second] = said.skipped as [SkippedHost, SkippedHost];
    expect([said.skipped.length, said.skippedMore, first.sessions.length, first.sessionsMore]).toEqual([SKIPPED_HOSTS_MAX, 3, SKIPPED_SESSIONS_MAX, 3]);
    expect(first.sessions.slice(0, 3).map(({ name }) => name)).toEqual([`${rocket}…`, rocket, "ab\ufffd"]);
    expect(first.hostLabel).toBe(`${rocket}…`);
    expect(second).not.toHaveProperty("sessionsMore");
  });
});

describe("[TC-PDAUTO-606] a pick that waits", () => {
  const WAITS: Json = { want: "shell" };

  it("[TC-PDAUTO-606] writes them down at once, and then only when they changed", async () => {
    const at = await fleet({ h1: ["w1"], h2: ["w1"] });
    at.sessions["h1/w1"] = doing({ state: "busy" });
    Object.assign(at.views, { h2: { online: false } });
    const run = await at.start(await at.workflow(WAITS));
    const first = await at.pick(run);
    expect([first.status, skippedOf(first.output)]).toEqual(["waiting", [["h1", "no-session", "w1 state busy"], ["h2", "offline"]]]);

    const seen = watched(at);
    const wakes = first.wakes;
    for (let beat = 0; beat < 5; beat += 1) await at.beat("h1");
    expect((await at.pick(run)).wakes).toBeGreaterThanOrEqual(wakes + 5);
    expect(seen).toEqual({ outputs: [], told: 0 });

    at.sessions["h1/w1"] = doing({ state: "idle", profile: "claude" });
    await at.beat("h1");
    await at.beat("h1");
    expect([seen.outputs.length, seen.told, skippedOf((await at.pick(run)).output)]).toEqual([1, 1, [["h1", "no-session", "w1 state idle"], ["h2", "offline"]]]);
  });

  it("[TC-PDAUTO-606] takes a session once there is one, and says only what is true then", async () => {
    const at = await fleet({ h1: ["w1"], h2: ["w1"] });
    Object.assign(at.sessions, { "h1/w1": doing({ state: "busy" }), "h2/w1": doing({ state: "busy" }) });
    const run = await at.start(await at.workflow(WAITS));
    delete at.sessions["h2/w1"];
    await at.beat("h2");
    const { status, output } = await at.pick(run);
    expect([status, output?.hostId, skippedOf(output)]).toEqual(["succeeded", "h2", [["h1", "no-session", "w1 state busy"]]]);
  });

  it("[TC-PDAUTO-606] keeps them when it ends with NO_SESSION", async () => {
    const at = await fleet({ h1: ["w1"] });
    at.sessions["h1/w1"] = doing({ state: "program" });
    const run = await at.start(await at.workflow(WAITS));
    at.f.clock.now += 31 * MINUTE;
    await at.f.settle();
    const { status, code, output } = await at.pick(run);
    expect([status, code, skippedOf(output)]).toEqual(["failed", "NO_SESSION", [["h1", "no-session", "w1 state program"]]]);
  });

  it("[TC-PDAUTO-606] says that no host is in its reach", async () => {
    const at = await fleet({ h1: ["w1"] });
    expect((await at.pick(await at.start(await at.workflow({ tags: ["build"] })))).output).toEqual({ skipped: [] });
  });
});

describe("[TC-PDAUTO-607] a run read through a team share", () => {
  it.each([["took a session", "shell"], ["waits for one", "busy"]])("[TC-PDAUTO-607] does not say what its pick did not take, when it %s", async (_name, state) => {
    const ids = Array.from({ length: SKIPPED_HOSTS_MAX + 4 }, (_, index) => `machine-${index}`);
    const at = await fleet(Object.fromEntries(ids.map((id) => [id, ["w1"]])));
    for (const id of ids) at.sessions[`${id}/w1`] = { ...doing({ state: id === ids[0] ? state : "busy" }), name: `secret-${id}` };
    const run = await at.f.service.getRun(ORG, await at.start(await at.workflow({})), OWNER);
    const pickOf = ({ steps }: typeof run) => steps.find((step) => step.nodeId === "pick");
    expect(skippedOf(pickOf(run)?.output ?? null)).toHaveLength(SKIPPED_HOSTS_MAX);
    expect(pickOf(run)?.output?.skippedMore).toBe(state === "shell" ? 3 : 4);
    expect(JSON.stringify(run)).toContain("secret-machine-1");

    const shared = runForSharedReader(run);
    expect(Object.keys(pickOf(shared)?.output ?? {}).filter((key) => key.startsWith("skipped"))).toEqual([]);
    expect(JSON.stringify(shared)).not.toMatch(/machine-[1-9]|no-session/);
    expect(pickOf(shared)?.output?.sessionName).toBe(pickOf(run)?.output?.sessionName);
    // The same word says something else on another kind of step, and stays there.
    const find = { ...pickOf(run)!, nodeId: "find", nodeType: "issue.find", output: { skipped: { total: 2 } } };
    expect(runForSharedReader({ ...run, steps: [find] }).steps[0]?.output).toEqual({ skipped: { total: 2 } });
  });
});

describe("[TC-PDAUTO-625] the account of a pick in a run read through a team share", () => {
  it("[TC-PDAUTO-625] is not named, nor what it had left, and its owner reads both", async () => {
    const at = await fleet({ h1: ["w1"], h2: ["w1"] });
    const next = at.f.clock.now + MINUTE;
    const measured = { remainingPct: 42, window: "weekly" };
    for (const [id, remainingPct] of [["h1", 42], ["h2", 7]] as const) {
      hostAiFacts.noteLabels(id, { claude: `${id}-private@example.com` });
      at.views[id] = { accountLabels: { claude: `${id}-private@example.com` }, usage: [{ provider: "claude", processes: 1, ts: next / 1000, windows: [{ key: "weekly", remainingPct, usedPct: 100 - remainingPct, resetsAt: next / 1000 + 3_600 }] }] } as never;
    }
    try {
      const run = await at.f.service.getRun(ORG, await at.start(await at.workflow({ order: "mostRemaining", program: "claude" })), OWNER);
      const pick = run.steps.find((step) => step.nodeId === "pick")!;
      expect(pick.output).toMatchObject({ account: "h1-private@example.com", usage: measured });
      const shared = runForSharedReader(run);
      expect(shared.steps.find((step) => step.nodeId === "pick")?.output).toEqual({ backend: "tmux", sessionName: "w1", leaseId: pick.output?.leaseId });
      expect(JSON.stringify(shared)).not.toMatch(/private@example|remainingPct|weekly/);
      // Also in an answer that holds the run, and in each pass of a group the pick is in.
      const passes = { run: { ...run, steps: [{ ...pick, pass: 1 }, { ...pick, pass: 2 }] } };
      expect(JSON.stringify(runForSharedReader(passes))).not.toMatch(/private@example|remainingPct|weekly/);
      // A step that says something else under these names keeps it.
      const answer = { ...pick, nodeId: "job", nodeType: "agent.run", output: { account: "said", usage: "said" } };
      expect(runForSharedReader({ ...run, steps: [answer] }).steps[0]?.output).toEqual({ account: "said", usage: "said" });
    } finally {
      for (const id of ["h1", "h2"]) hostAiFacts.forget(id);
    }
  });
});

it("[TC-PDAUTO-709] chosen excludes a default shell even when the person switches it back during acquisition", async () => {
  const NOW = 2_000_000_000;
  const at = await fleet({ h1: ["w1", "w2"] });
  at.views.h1 = { reportedAt: NOW, terminal: { startClearsLine: true } as HostView["terminal"] };
  const shell = doing({ state: "shell", since: NOW - 11 * 60 });
  const byDefault = { ...shell, automation: switched({ enabledFrom: "organization" }) };
  at.sessions["h1/w1"] = byDefault;
  at.sessions["h1/w2"] = shell;
  const chosen = await at.workflow({ offered: "chosen" });
  expect(await at.go(chosen)).toBe("h1/w2");
  at.during.look = async () => { at.sessions["h1/w2"] = byDefault; };
  const waiting = await at.pick(await at.start(chosen));
  expect(waiting.status).toBe("waiting");
  expect(skippedOf(waiting.output)).toEqual([["h1", "no-session", "w1 not-offered shell", "w2 not-offered shell"]]);
  expect(await at.go(await at.workflow({}))).toBe("h1/w1");
});
