import { afterEach, describe, expect, it } from "bun:test";
import { COMMAND_ARG_MAX, LOOK_HOSTS_MAX, textLength } from "@pdmux/core";

import type { HostView } from "../hosts/host-view";
import type { HostSession } from "../terminal/session-renames";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type Json } from "./engine-run.fixture";
import { AccountUsage } from "./host-usage";
import { fleet, hostId, MINUTE, reported, type Fleet } from "./pick-fleet.fixture";
import { hostsInReach, PickLook } from "./pick-look";
import { runForSharedReader } from "./run-redaction";
import { lookAtHosts, type LookedHost, type LookOutput } from "./session-look";
import type { WorkflowStep } from "./workflow.entity";

/** What a `session.look` says of the hosts a later `session.pick` would go by, and which way it goes. */

afterEach(cleanEngineRuns);

const [H1, H2, H3, H4] = [hostId(1), hostId(2), hostId(3), hostId(4)];
const NOW = Date.parse("2026-12-16T09:00:00Z");
const MOST: Json = { order: "mostRemaining", program: "claude" };
const FREE: Partial<HostView>["resource"] = { cpuPct: 5, memPct: 20, load1: 0.1 } as HostView["resource"];

/** A look, and the pick it looks for. Drawn only on `none`, the pick is never reached and the run ends with what the look found. */
const looking = (pick: Json, config: Json = {}, whens: string[] = ["none"]): Json =>
  flow([{ id: "look", type: "session.look", config: { pick: "pick", ...config } }, { id: "pick", type: "session.pick", config: { want: "shell", ...pick } }],
    [["start", "look"], ...whens.map((when): [string, string, string] => ["look", "pick", when])]);

async function looked(at: Fleet, raw: Json, options: { dryRun?: boolean } = {}): Promise<{ look: WorkflowStep; pick: WorkflowStep | undefined; runId: string }> {
  const { id } = await at.f.service.create(ORG, OWNER, raw);
  const runId = await at.start(id, options);
  const steps = await at.f.steps(runId);
  return { look: steps.get("look")!, pick: steps.get("pick"), runId };
}

const outputOf = (step: WorkflowStep): LookOutput => step.output as unknown as LookOutput;
const hostsOf = (step: WorkflowStep): string[] => outputOf(step).hosts.map(({ hostId }) => hostId);

describe("[TC-PDAUTO-608] a look says what the pick after it would find", () => {
  it("[TC-PDAUTO-608] the hosts in the pick's order, with what their accounts have left, their load and their free sessions", async () => {
    const at = await fleet({ h1: ["w1", "w2", "w3"], h2: ["w1"], h3: ["w1"] });
    const next = at.f.clock.now + MINUTE;
    at.f.engine.setPorts({ coresOf: (hostId) => (hostId === "h1" ? 8 : null) });
    at.sessions["h1/w3"] = { activity: { state: "busy", source: "process" } as HostSession["activity"] };
    at.views.h1 = { label: "build one", tags: ["build", "fast"], resource: { ...FREE, load1: 20 } as HostView["resource"], usage: [reported(next, { session: 80, weekly: 40 }, { account: "work" })] };
    at.views.h2 = { usage: [reported(next, { weekly: 70 })] };
    const { look, pick } = await looked(at, looking(MOST));
    expect([look.status, look.branch, pick]).toEqual(["succeeded", "clear", undefined]);
    expect(look.output).toEqual({
      hosts: [
        { hostId: "h2", hostLabel: "h2", tags: [], freeSessions: 1, account: null, usage: { remainingPct: 70, window: "weekly", measuredAt: "2026-12-16T00:01:00.000Z", stale: false }, load1: null, cores: null, cpuPct: null, memPct: null, blocked: null },
        { hostId: "h1", hostLabel: "build one", tags: ["build", "fast"], freeSessions: 2, account: "work", usage: { remainingPct: 40, window: "weekly", measuredAt: "2026-12-16T00:01:00.000Z", stale: false }, load1: 20, cores: 8, cpuPct: 5, memPct: 20, blocked: "load" },
        { hostId: "h3", hostLabel: "h3", tags: [], freeSessions: 1, account: null, usage: null, load1: null, cores: null, cpuPct: null, memPct: null, blocked: null },
      ],
      count: 3,
      unclear: [],
    });
  });

  it.each<[string, Json]>([
    ["listed", {}],
    ["least recently taken", { order: "leastRecent" }],
    ["most left", MOST],
    ["hosts it names, in their order", { hostIds: [H4, H2] }],
    ["hosts with a tag", { tags: ["build"] }],
    ["sessions it leaves to people", { keepFree: 1 }],
    ["hosts with the program", { program: "claude" }],
  ])("[TC-PDAUTO-608] its first host is the one the pick takes: %s", async (_name, config) => {
    const at = await fleet({ off: ["w1", "w2"], [H1]: ["w1"], [H2]: ["w1", "w2"], [H3]: ["w1", "w2"], [H4]: ["w1", "w2"] });
    const next = at.f.clock.now + 2 * MINUTE;
    at.views.off = { online: false };
    at.views[H1] = { usage: [reported(next, { weekly: 10 })] };
    at.views[H3] = { tags: ["build"], usage: [reported(next, { weekly: 60 })] };
    at.f.engine.setPorts({ programsOf: (hostId) => (hostId === H1 ? ["codex"] : ["claude"]) });
    // The first host listed was taken from last, so that the order of turns is another than the list's.
    await at.go(await at.workflow({ hostIds: [H1] }));
    const { look, pick } = await looked(at, looking(config, {}, ["clear", "unclear", "none"]));
    expect(pick?.status).toBe("succeeded");
    expect(hostsOf(look)[0]).toBe(String(pick?.output?.hostId));
    expect(hostsOf(look)).not.toContain("off");
  });

  it("[TC-PDAUTO-608] it takes nothing: no session, no place, no turn of a host", async () => {
    const at = await fleet({ h1: ["w1"], h2: ["w1"] });
    const turns = { order: "leastRecent" };
    for (let time = 0; time < 2; time += 1) expect(hostsOf((await looked(at, looking(turns))).look)).toEqual(["h1", "h2"]);
    expect((await at.list()).flatMap((view) => view.sessions ?? []).filter((session) => session.automation?.lease)).toEqual([]);
    expect(at.f.out).toEqual([]);
    expect(await at.go(await at.workflow(turns))).toBe("h1/w1");
  });

  it("[TC-PDAUTO-608] a dry run looks too, and so does a server that sends nothing to sessions, for a run that may end without one", async () => {
    const at = await fleet({ h1: ["w1"] });
    expect(hostsOf((await looked(at, looking({}), { dryRun: true })).look)).toEqual(["h1"]);

    const f = await engineRun({ flags: { workflows: async () => true, automation: async () => false } });
    const run = await f.start(looking({}));
    const steps = await f.steps(run.id);
    expect([steps.get("look")?.branch, steps.get("pick")?.status, (await f.run(run.id)).status]).toEqual(["clear", undefined, "succeeded"]);
    expect(hostsOf(steps.get("look")!)).toEqual([HOST]);
  });

  it("[TC-PDAUTO-608] each pass of a repeat group looks anew", async () => {
    const at = await fleet({ h1: ["w1", "w2"], h2: ["w1", "w2"] });
    const left = (h1: number, h2: number): void => {
      at.views.h1 = { usage: [reported(at.f.clock.now, { weekly: h1 })] };
      at.views.h2 = { usage: [reported(at.f.clock.now, { weekly: h2 })] };
    };
    at.f.clock.now += MINUTE;
    left(90, 20);
    at.f.clock.now -= MINUTE;
    // The first pass's pick holds its session, and then the accounts change.
    at.during.look = async () => left(10, 70);
    const inside = { group: "loop" };
    const { id } = await at.f.service.create(ORG, OWNER, flow([
      { id: "loop", type: "repeat", config: { max: 2 } },
      { id: "look", type: "session.look", config: { pick: "pick" }, ...inside },
      { id: "pick", type: "session.pick", config: { want: "shell", ...MOST }, ...inside },
    ], [["start", "loop"], ["look", "pick", "clear"], ["pick", "loop"]]));
    const { steps } = await at.f.service.getRun(ORG, await at.start(id), OWNER);
    const looks = steps.filter((step) => step.nodeId === "look").sort((a, b) => a.pass - b.pass);
    expect(looks.map((step) => [step.pass, (step.output as unknown as LookOutput).hosts.map(({ hostId, usage }) => `${hostId}:${usage?.remainingPct}`)])).toEqual([[1, ["h1:90", "h2:20"]], [2, ["h2:70", "h1:10"]]]);
  });

  it("[TC-PDAUTO-608] a script gets the hosts as one argument, and what did not fit is counted", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => hostId(index));
    const at = await fleet(Object.fromEntries(ids.map((id) => [id, ["w1"]])));
    for (const id of ids) at.views[id] = { tags: Array.from({ length: 4 }, () => "🛠".repeat(60)) };
    const decide = flow([
      { id: "look", type: "session.look", config: { pick: "pick" } },
      { id: "choose", type: "host.exec", config: { hostId: hostId(0), command: "choose", args: ["{{ nodes.look.output.hosts }}", "{{ nodes.look.output.count }}"] } },
      { id: "pick", type: "session.pick", config: { want: "shell" } },
    ], [["start", "look"], ["look", "choose", "unclear"], ["choose", "pick"]]);
    const { look } = await looked(at, decide);
    const { hosts, count, hostsMore } = outputOf(look);
    expect(count).toBe(60);
    expect(hosts.length).toBeGreaterThan(1);
    expect(hosts.length + (hostsMore ?? 0)).toBe(60);
    const sent = at.f.out.find((one) => one.kind === "exec")?.what as { args: string[] };
    expect(JSON.parse(sent.args[0]!)).toEqual(hosts);
    expect([textLength(sent.args[0]!) <= COMMAND_ARG_MAX, sent.args[1]]).toEqual([true, "60"]);
    // As many as fit, counted in characters as the limit is: an emoji is one. Another host, all of which are as long, would not have.
    expect(textLength(JSON.stringify([...hosts, hosts[0]]))).toBeGreaterThan(COMMAND_ARG_MAX);
    expect(sent.args[0]!.length).toBeGreaterThan(COMMAND_ARG_MAX);
  });

  it("[TC-PDAUTO-608] names are cut by whole characters, and one long host is listed all the same", () => {
    const name = `${"h".repeat(63)}🛠🛠`;
    const { output } = at(view("h1", { label: name, tags: Array.from({ length: 200 }, () => "t".repeat(64)) }), view("h2"));
    expect(output.hosts.map(({ hostLabel }) => hostLabel)).toEqual([`${"h".repeat(63)}🛠…`]);
    expect([output.count, output.hostsMore]).toEqual([2, 1]);
    const many = at(...Array.from({ length: LOOK_HOSTS_MAX + 2 }, (_, index) => view(`${index}`)));
    expect(many.output.hosts.length).toBeLessThanOrEqual(LOOK_HOSTS_MAX);
    expect(JSON.stringify(many.output.hosts).length).toBeLessThanOrEqual(COMMAND_ARG_MAX);
  });
});

const view = (id: string, extra: Partial<HostView> = {}): HostView => ({
  id, label: id, online: true, enabled: true, tags: [], usage: [], accountLabels: {}, clockBehindMs: 0,
  sessions: [{ name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: { state: "shell", source: "process" }, automation: { enabled: true, enabledFrom: "session", lease: null, pending: null } }],
  ...extra,
}) as unknown as HostView;

/** What a look with `config` says of `views`, tried in the order they are given. */
function lookWith(config: Json, views: HostView[], program: string | null = "claude"): ReturnType<typeof lookAtHosts> {
  const reach = hostsInReach(views, undefined, { want: "shell" }, () => null);
  return lookAtHosts(config, { reach, candidates: new PickLook(reach).candidates, accounts: new AccountUsage(views, program, NOW), coresOf: () => 4 });
}
const at = (...views: HostView[]): ReturnType<typeof lookAtHosts> => lookWith({}, views);

describe("[TC-PDAUTO-609] a look says whether the first host is plainly the one", () => {
  const left = (weekly: number, account?: string, ago = 0): Partial<HostView> => ({ usage: [reported(NOW, { weekly }, { ago, ...(account ? { account } : {}) })] });
  const busy = { resource: { cpuPct: 5, memPct: 99, load1: 0.1 } as HostView["resource"] };

  it.each<[string, HostView[], Json, string, string[]]>([
    ["no host", [], {}, "none", []],
    ["one host, of which nothing is known", [view("a", busy)], {}, "clear", []],
    ["one far before the other", [view("a", left(80)), view("b", left(50))], {}, "clear", []],
    ["two as far apart as counts as close", [view("a", left(60)), view("b", left(50))], {}, "unclear", ["close"]],
    ["two just further apart", [view("a", left(61)), view("b", left(50))], {}, "clear", []],
    ["two as close as the step says", [view("a", left(61)), view("b", left(50))], { closePct: 11 }, "unclear", ["close"]],
    ["two equal ones, with 0", [view("a", left(50)), view("b", left(50))], { closePct: 0 }, "unclear", ["close"]],
    ["hosts of one account, which are one to choose between", [view("a", left(60, "work")), view("b", left(60, "work")), view("c", left(20, "home"))], {}, "clear", []],
    ["the next account after the ones that share the first", [view("a", left(60, "work")), view("b", left(60, "work")), view("c", left(55, "home"))], {}, "unclear", ["close"]],
    ["an account nobody named", [view("a", left(60)), view("b", left(58))], {}, "unclear", ["close"]],
    ["one nobody measured before one with usage", [view("a"), view("b", left(50))], {}, "unclear", ["unknown"]],
    ["one nobody measured behind it", [view("a", left(50)), view("b")], {}, "clear", []],
    ["one measured too long ago", [view("a", left(90, undefined, 3 * 60 * MINUTE)), view("b", left(50))], {}, "unclear", ["unknown"]],
    ["one too busy to start an AI CLI on", [view("a", { ...left(90), ...busy }), view("b", left(50))], {}, "unclear", ["busy"]],
    ["a busy one behind it", [view("a", left(90)), view("b", { ...left(50), ...busy })], {}, "clear", []],
    ["all three at once", [view("a", { ...left(52, undefined, 3 * 60 * MINUTE), ...busy }), view("b", left(50))], {}, "unclear", ["unknown", "close", "busy"]],
    ["a reason the step does not count", [view("a", { ...left(52), ...busy }), view("b", left(50))], { unclearWhen: ["busy"] }, "unclear", ["busy"]],
    ["no reason counted", [view("a", { ...left(52), ...busy }), view("b", left(50))], { unclearWhen: [] }, "clear", []],
  ])("[TC-PDAUTO-609] %s", (_name, views, config, branch, unclear) => {
    const said = lookWith(config, views);
    expect([said.branch, said.output.unclear]).toEqual([branch as never, unclear as never]);
    expect(said.output.count).toBe(views.length);
  });

  it("[TC-PDAUTO-680] every host of an account is shown to a script and a judge with the account's value, and the close one is found by it", () => {
    const resets = { weekly: 48 * 60 * MINUTE };
    const measured = view("a", { usage: [reported(NOW, { weekly: 18 }, { account: "work", ago: 27 * MINUTE, resets })] });
    const redrawn = view("b", { usage: [reported(NOW, { weekly: 37 }, { account: "work", resets })] });
    const { output } = lookWith({}, [measured, redrawn, view("c", left(20, "home"))]);
    expect(output.hosts.map(({ hostId, usage }) => [hostId, usage?.remainingPct, usage?.measuredAt === new Date(NOW - 27 * MINUTE).toISOString()])).toEqual([["a", 18, true], ["b", 18, true], ["c", 20, false]]);
    expect(output.unclear).toEqual(["close"]);
  });

  it("[TC-PDAUTO-609] a pick that names no program knows of no usage", () => {
    expect(lookWith({}, [view("a", left(90)), view("b", left(20))], null).output.unclear).toEqual(["unknown"]);
  });

  it("[TC-PDAUTO-609] it decides on the hosts it does not list too", () => {
    const long = { tags: Array.from({ length: 30 }, () => "t".repeat(60)) };
    const views = [...["a", "b", "c", "d"].map((id) => view(id, { ...long, ...left(60, "work") })), view("e", left(55, "home"))];
    const { output } = lookWith({}, views);
    expect(output.hosts.map(({ hostId }) => hostId)).not.toContain("e");
    expect(output.unclear).toEqual(["close"]);
  });

  it("[TC-PDAUTO-609] the run goes the way it says", async () => {
    const fleetOf = async (config: Json, hosts: Record<string, string[]>): Promise<Array<string | null | undefined>> => {
      const { look, pick } = await looked(await fleet(hosts), looking(config, {}, ["unclear"]));
      return [look.branch, pick?.status];
    };
    expect(await fleetOf({}, { h1: ["w1"], h2: ["w1"] })).toEqual(["unclear", "succeeded"]);
    expect(await fleetOf({}, { h1: ["w1"] })).toEqual(["clear", undefined]);
    expect(await fleetOf({ tags: ["gpu"] }, { h1: ["w1"] })).toEqual(["none", undefined]);
  });
});

describe("[TC-PDAUTO-614] a run read through a team share", () => {
  it("[TC-PDAUTO-614] does not say which hosts its look found, nor how many", async () => {
    const at = await fleet({ "machine-1": ["w1"], "machine-2": ["w1"] });
    at.views["machine-1"] = { label: "secret-1", tags: ["secret-tag"], usage: [reported(at.f.clock.now + MINUTE, { weekly: 33 }, { account: "secret-account" })] };
    const { runId } = await looked(at, looking({}));
    const run = await at.f.service.getRun(ORG, runId, OWNER);
    const own = run.steps.find((step) => step.nodeId === "look");
    expect((own?.output as { hosts: LookedHost[] }).hosts).toHaveLength(2);

    const shared = runForSharedReader(run);
    expect(shared.steps.find((step) => step.nodeId === "look")?.output).toEqual({ unclear: ["unknown"] });
    expect(JSON.stringify(shared)).not.toMatch(/machine-|secret/);
  });

  it("[TC-PDAUTO-614] nor how many more than were listed", async () => {
    const at = await fleet(Object.fromEntries(Array.from({ length: LOOK_HOSTS_MAX + 2 }, (_, index) => [`machine-${index}`, ["w1"]])));
    const { runId } = await looked(at, looking({}));
    const run = await at.f.service.getRun(ORG, runId, OWNER);
    expect(Number(run.steps.find((step) => step.nodeId === "look")?.output?.hostsMore)).toBeGreaterThan(0);
    const shared = runForSharedReader(run);
    expect(shared.steps.find((step) => step.nodeId === "look")?.output).toEqual({ unclear: ["unknown"] });
    expect(JSON.stringify(shared)).not.toContain("hostsMore");
  });
});

it("[TC-PDAUTO-714] a look and a pick can rank by usage without reserving the account, still respecting the host limit", async () => {
  const at = await fleet({ [H1]: ["w1"], [H2]: ["w1"], [H3]: ["w1"] });
  const next = at.f.clock.now + MINUTE;
  at.views[H1] = { usage: [reported(next, { weekly: 20 })] };
  at.views[H2] = { usage: [reported(next, { weekly: 60 })] };
  at.views[H3] = { usage: [reported(next, { weekly: 90 })] };
  const raw = looking({ ...MOST, holdAccount: false, maxPerHost: 1 }, {}, ["none", "clear", "unclear"]);
  const { id } = await at.f.service.create(ORG, OWNER, raw);
  const first = await at.start(id);
  expect((await at.pick(first)).output?.hostId).toBe(H3);
  await at.f.slots.claim([{
    kind: "lease", hostId: H3, organizationId: ORG, holderId: crypto.randomUUID(), resource: `lease:${H3}/tmux/$3`, runId: first,
    expiresAt: new Date(next + 10 * MINUTE),
  }]);
  const steps = await at.f.steps(await at.start(id));
  expect(hostsOf(steps.get("look")!)).toEqual([H2, H1]);
  expect(steps.get("pick")?.output).toMatchObject({ hostId: H2, usage: { remainingPct: 60 } });
});

it("[TC-PDAUTO-711] a look and its pick both skip a full host and default-only shells", async () => {
  const at = await fleet({ [H1]: ["w1", "w2"], [H2]: ["w1"], [H3]: ["w1"] });
  at.views[H2] = { reportedAt: NOW / 1000, terminal: { startClearsLine: true } as HostView["terminal"] };
  at.sessions[`${H2}/w1`] = {
    activity: { state: "shell", since: NOW / 1000 - 700, source: "process" } as HostSession["activity"],
    automation: { enabled: true, enabledFrom: "organization", wakeOnNotes: true, wakeOnNotesFrom: "organization", lease: null, pending: null },
  };
  const raw = looking({ offered: "chosen", maxPerHost: 1 }, {}, ["none", "clear", "unclear"]);
  const { id } = await at.f.service.create(ORG, OWNER, raw);
  const first = await at.start(id);
  expect((await at.pick(first)).output?.hostId).toBe(H1);
  const holderId = crypto.randomUUID();
  await at.f.slots.claim([{
    kind: "lease", hostId: H1, organizationId: ORG, holderId, resource: `lease:${H1}/tmux/$3`, runId: first,
    expiresAt: new Date(at.f.clock.now + 10 * MINUTE),
  }]);
  const steps = await at.f.steps(await at.start(id));
  expect(hostsOf(steps.get("look")!)).toEqual([H3]);
  expect(steps.get("pick")?.output).toMatchObject({ hostId: H3, skipped: [{ reason: "host-limit" }, { reason: "no-session" }] });
  await at.f.slots.release(holderId);
  expect((await at.pick(await at.start(id))).output?.hostId).toBe(H1);
});
