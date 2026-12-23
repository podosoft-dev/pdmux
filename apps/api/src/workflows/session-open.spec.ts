import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { whyNotFree } from "../automation/session-pool";
import { hostAiFacts } from "../hosts/host-ai-facts";
import { cleanEngineRuns, flow, ORG, OWNER } from "./engine-run.fixture";
import { alive, live, MINUTE, openFleet, stopOpenFleets, type OpenFleet } from "./open-session.fixture";
import { runForSharedReader } from "./run-redaction";
import type { SessionOpener } from "./session-open";
import { WorkflowStep } from "./workflow.entity";

/** `session.pick` with `open`: a session is opened where none is free. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";
const sessionsOf = (at: OpenFleet): number => at.hosts.reduce((sum, host) => sum + alive(host).length, 0);

describe("[TC-PDAUTO-755] nothing is opened unless it is asked for and needed", () => {
  it("[TC-PDAUTO-755] a pick without `open` waits as before, with the output it always had", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    for (const open of [undefined, false]) {
      const step = await at.pick(await at.start(await at.save({ open })));
      expect([step.status, step.output]).toEqual(["waiting", { skipped: [{ hostId: A, hostLabel: "host-1", reason: "no-session", sessions: [] }] }]);
    }
    expect([at.asked, await at.remembered()]).toEqual([[], 0]);
  });

  it("[TC-PDAUTO-755] a free shell anywhere is taken before one is opened, and is not one the run opened", async () => {
    const at = await openFleet();
    await at.beat(at.add(A));
    await at.beat(at.add(B, { live: [live("w1")] }));
    const run = await at.start(await at.save());
    const step = await at.pick(run);
    expect(step).toMatchObject({ status: "succeeded", output: { hostId: B, sessionName: "w1" } });
    expect(step.output).not.toHaveProperty("opened");
    expect([at.asked, await at.remembered()]).toEqual([[], 0]);
  });

  it("[TC-PDAUTO-755] opens one where there is none, takes it, and the shell keeps its ten minutes for everybody else", async () => {
    const at = await openFleet();
    // A shell somebody left a minute ago, by the default only: nobody's to take yet.
    const host = at.add(A);
    await at.beat(host);
    host.live.push(live("mine", { lastOutputAt: Math.floor(at.f.clock.now / 1000) }));
    await at.beat(host);
    const step = await at.pick(await at.start(await at.save()));
    expect(step).toMatchObject({ status: "succeeded", output: { hostId: A, backend: "native", opened: true } });
    expect(step.output).not.toHaveProperty("opening");
    expect(at.asked).toEqual([`1 ${String(step.output?.sessionName)}`]);
    expect(alive(host).map(({ name }) => name)).toEqual(["mine", String(step.output?.sessionName)]);
    expect(at.audits.find(({ action }) => action === "workflow.session.opened")).toMatchObject({ actorId: "owner", targetId: A, metadata: { sessionKey: step.output?.sessionKey, code: null } });
  });
});

it("[TC-PDAUTO-755] the ten minutes are waived for the one session the run has just opened, and for no other", async () => {
  const at = await openFleet();
  const host = at.add(A);
  await at.beat(host);
  const now = Math.floor(at.f.clock.now / 1000);
  host.live.push(live("opened", { createdAt: now, lastOutputAt: now }), live("mine", { createdAt: now, lastOutputAt: now }));
  await at.beat(host);
  const view = await at.view(host);
  const opened = host.live[0]!.id;
  const refusals = (own?: string) => view.sessions.map((one) => whyNotFree(view, one, { want: "shell", held: false, ...(own ? { opened: own } : {}) }));
  expect([refusals(), refusals(opened)]).toEqual([["not-offered", "not-offered"], [null, "not-offered"]]);
  host.live[0]!.attached = 1;
  await at.beat(host);
  const watched = await at.view(host);
  expect(whyNotFree(watched, watched.sessions[0]!, { want: "shell", held: false, opened })).toBe("not-offered");
});

describe("[TC-PDAUTO-757] one session, whatever happens to the answer", () => {
  it.each(["lost", "never"])("[TC-PDAUTO-757] the answer is %s and the server starts again: the same session is taken", async (opens) => {
    const at = await openFleet();
    const host = at.add(A, { opens });
    await at.beat(host);
    host.silent = true;
    const run = await at.start(await at.save());
    expect(await at.pick(run)).toMatchObject({ status: "waiting", output: { opening: { hostId: A } } });
    at.f.restart();
    await at.sweep();
    expect([at.asked.length, (await at.pick(run)).status]).toEqual([1, "waiting"]);
    host.silent = false;
    await at.beat(host);
    await at.sweep();
    expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { opened: true, sessionName: host.live[0]?.name } });
    expect([at.asked.length, alive(host).length]).toEqual([1, 1]);
  });

  it("[TC-PDAUTO-757] the server stopped before it sent anything: asked again only after a report that could have shown it, by the same name", async () => {
    const at = await openFleet();
    const host = at.add(A, { opens: "unsent" });
    await at.beat(host);
    const run = await at.start(await at.save());
    at.f.restart();
    host.opens = "ok";
    await at.f.engine.refreshWatch();
    await at.beat(host, 20_000);
    expect(at.asked.length).toBe(1);
    await at.beat(host, 20_000);
    expect(at.asked.length).toBe(2);
    expect(new Set(at.asked).size).toBe(1);
    expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { opened: true } });
    expect(alive(host).length).toBe(1);
  });

  it("[TC-PDAUTO-757] a refusal opens none there for a while, and the next host is asked", async () => {
    const at = await openFleet();
    await at.beat(at.add(A, { opens: "SESSION_LIMIT" }));
    await at.beat(at.add(B));
    const run = await at.start(await at.save());
    await at.beat(at.hosts[1]!);
    expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { hostId: B, opened: true, skipped: [{ hostId: A }] } });
    expect(at.asked.map((one) => one[0])).toEqual(["1", "2"]);
  });

  it("[TC-PDAUTO-757] a person who typed in the new shell first keeps it", async () => {
    const at = await openFleet();
    const host = at.add(A, { opens: "lost", silent: true });
    await at.beat(host);
    const run = await at.start(await at.save());
    Object.assign(host.live[0]!, { typedAt: Math.floor(at.f.clock.now / 1000) });
    await at.beat(host);
    expect(await at.pick(run)).toMatchObject({ status: "waiting", output: { openFailed: [{ hostId: A, code: "SESSION_IN_USE" }] } });
    await at.sweep();
    expect([at.ended, alive(host).length, await at.remembered()]).toEqual([[], 1, 0]);
  });
});

describe("[TC-PDAUTO-758] only where the organization and the owner may", () => {
  it("[TC-PDAUTO-758] not while sessions nobody decided for take no automated input", async () => {
    const at = await openFleet();
    at.settings.automatedInputDefault = false;
    await at.beat(at.add(A));
    const run = await at.start(await at.save());
    expect(await at.pick(run)).toMatchObject({ status: "waiting", output: { skipped: [{ hostId: A, reason: "open-off" }] } });
    expect(at.asked).toEqual([]);
    at.settings.automatedInputDefault = true;
    await at.beat(at.hosts[0]!);
    expect(at.asked.length).toBe(1);
  });

  it("[TC-PDAUTO-758] not while the organization's automation is paused", async () => {
    const at = await openFleet();
    await at.beat(at.add(A, { opens: "TERMINAL_REFUSED" }));
    const run = await at.start(await at.save());
    expect(at.asked.length).toBe(1);
    at.settings.automationPaused = true;
    for (let minute = 0; minute < 4; minute++) await at.beat(at.hosts[0]!, MINUTE);
    expect([at.asked.length, (await at.pick(run)).status]).toEqual([1, "waiting"]);
  });

  it("[TC-PDAUTO-758] as the run's owner, and what the host's terminal door refuses is not opened", async () => {
    const at = await openFleet();
    await at.beat(at.add(A, { opens: "TERMINAL_REFUSED" }));
    const run = await at.start(await at.save());
    expect(at.owners).toEqual([{ userId: "owner", userName: "Owner", scopeId: ORG }]);
    await at.beat(at.hosts[0]!);
    expect(await at.pick(run)).toMatchObject({ status: "waiting", output: { openFailed: [{ code: "TERMINAL_REFUSED" }], skipped: [{ reason: "open-failed" }] } });
    expect(at.audits.find(({ action }) => action === "workflow.session.opened")?.metadata).toMatchObject({ code: "TERMINAL_REFUSED" });
  });

  it("[TC-PDAUTO-758] an owner who may only look opens nothing", async () => {
    const at = await openFleet();
    await at.beat(at.add(A));
    const id = await at.save();
    // The owner was demoted since: the engine asks at every step.
    (at.f.engine as unknown as { deps: { authority: unknown } }).deps.authority = { ceilingFor: async () => "read" };
    const run = await at.start(id).catch(() => null);
    if (run) expect((await at.run(run)).status).toBe("failed");
    expect(at.asked).toEqual([]);
  });

  it.each([["open-unsupported", { ability: { nativeSessions: false } }], ["open-unsupported", { ability: { startClearsLine: false } }], ["busy", { load1: 500 }]] as const)("[TC-PDAUTO-758] %s: a host that cannot is said to", async (reason, extra) => {
    const at = await openFleet();
    at.f.engine.setPorts({ coresOf: () => 4 });
    await at.beat(at.add(A, extra));
    expect(await at.pick(await at.start(await at.save()))).toMatchObject({ status: "waiting", output: { skipped: [{ reason }] } });
    expect(at.asked).toEqual([]);
  });

  it("[TC-PDAUTO-758] none where another run drives the account", async () => {
    const at = await openFleet();
    await at.beat(at.add(A));
    hostAiFacts.noteLabels(A, { claude: "work" });
    try {
      at.f.engine.setPorts({ programsOf: () => ["claude"] });
      await at.f.slots.claim([{ resource: "account:claude/work", organizationId: ORG, hostId: B, kind: "flow", holderId: B, expiresAt: new Date(at.f.clock.now + 60 * MINUTE) }]);
      expect(await at.pick(await at.start(await at.save({ program: "claude" })))).toMatchObject({ status: "waiting", output: { skipped: [{ reason: "account-busy" }] } });
      expect(at.asked).toEqual([]);
    } finally {
      hostAiFacts.forget(A);
    }
  });
});

it("[TC-PDAUTO-759] a host that does not answer holds up no other run", async () => {
  const at = await openFleet();
  const slow = at.add(A, { opens: "never", silent: true, tags: ["slow"] });
  const other = at.add(B, { live: [live("w1")] });
  await at.beat(slow);
  await at.beat(other);
  // `settle` runs the steps one after another, as the one worker does: a step that waited for the host would never end.
  const first = await at.start(await at.save({ tags: ["slow"] }));
  const second = await at.start(await at.save({ hostIds: [B] }));
  expect([(await at.pick(first)).status, (await at.pick(second)).status]).toEqual(["waiting", "succeeded"]);
});

it("[TC-PDAUTO-760] a dry run opens nothing, and its look finds no host for that", async () => {
  const at = await openFleet();
  await at.beat(at.add(A));
  const run = await at.start(await at.save(), { dryRun: true });
  expect(await at.pick(run)).toMatchObject({ status: "waiting", output: { skipped: [{ reason: "no-session" }] } });
  const look = await looks(at, { dryRun: true });
  expect(look.branch).toBe("none");
  expect([at.asked, await at.remembered()]).toEqual([[], 0]);
});

describe("[TC-PDAUTO-761] never more than maxPerHost", () => {
  it("[TC-PDAUTO-761] of five runs at once two get a session each, and no other is opened", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    const id = await at.save();
    const runs: string[] = [];
    for (let n = 0; n < 5; n++) runs.push((await at.f.service.runManual(ORG, id, OWNER, {})).id);
    for (let n = 0; n < 6; n++) await at.beat(host);
    await at.settle();
    const states = await Promise.all(runs.map(async (run) => (await at.pick(run)).status));
    expect(states.filter((state) => state === "succeeded").length).toBe(2);
    expect([alive(host).length, at.asked.length]).toEqual([2, 2]);
  });

  it("[TC-PDAUTO-761] the sessions are counted again as one is about to be opened, not as the hosts were read", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    const id = await at.save({ maxPerHost: 1 });
    expect((await at.pick(await at.start(id))).status).toBe("succeeded");
    const late = await at.start(id);
    // As a step that read the hosts just before the first one took its session: it may still open there, for all it knows.
    await at.f.db.getRepository(WorkflowStep).update({ id: (await at.pick(late)).id }, { status: "running" });
    const { opener } = at.f.engine as unknown as { opener: SessionOpener };
    const begun = await opener.begin(await at.run(late), await at.pick(late), { view: await at.view(host), reason: null } as never, { workflowId: id, maxPerHost: 1 }, {});
    expect([begun, at.asked.length, alive(host).length]).toEqual([null, 1, 1]);
  });

  it("[TC-PDAUTO-761] a new session the workflow may no longer take is ended", async () => {
    const at = await openFleet();
    const host = at.add(A, { opens: "lost", silent: true });
    await at.beat(host);
    const id = await at.save({ maxPerHost: 1 });
    const first = await at.start(id);
    // Another run of the workflow comes to hold its one session there while the first one's is on its way.
    host.live.push(live("w1"));
    const second = await at.start(id);
    await at.beat(host, 1);
    host.silent = false;
    await at.settle();
    const states = [await at.pick(first), await at.pick(second)];
    expect(states.map(({ status }) => status).sort()).toEqual(["succeeded", "waiting"]);
    await at.sweep();
    const taken = states.find(({ status }) => status === "succeeded")!;
    expect(alive(host).map(({ name }) => name)).toContain(String(taken.output?.sessionName));
    expect((await at.f.db.getRepository(AutomationSlot).find()).filter(({ kind }) => kind === "lease").length).toBe(1);
    for (const run of [first, second]) await at.f.engine.cancel(await at.run(run), { id: "owner", name: "Owner" });
    await at.settle();
    await at.sweep();
    expect([alive(host).map(({ name }) => name), await at.remembered()]).toEqual([["w1"], 0]);
  });

  it("[TC-PDAUTO-761] one opened for a run that was cancelled meanwhile is ended", async () => {
    const at = await openFleet();
    const host = at.add(A, { opens: "lost", silent: true });
    await at.beat(host);
    const run = await at.start(await at.save());
    await at.f.engine.cancel(await at.run(run), { id: "owner", name: "Owner" });
    await at.settle();
    expect([alive(host).length, await at.remembered()]).toEqual([1, 1]);
    host.silent = false;
    await at.beat(host);
    await at.sweep();
    expect([alive(host).length, await at.remembered(), sessionsOf(at)]).toEqual([0, 0, 0]);
  });
});

/** A look and the pick it is for; the look's step. */
async function looks(at: OpenFleet, options: { dryRun?: boolean } = {}, config = {}): Promise<WorkflowStep> {
  const { id } = await at.f.service.create(ORG, OWNER, flow([
    { id: "look", type: "session.look", config: { pick: "pick" } },
    { id: "pick", type: "session.pick", config: { want: "shell", open: true, maxPerHost: 1, ...config } },
  ], [["start", "look"], ["look", "pick", "clear"], ["look", "pick", "unclear"]]));
  return (await at.f.steps(await at.start(id, options))).get("look")!;
}

it("[TC-PDAUTO-762] a look names the hosts where a session can be opened, and only where the pick would open one", async () => {
  const at = await openFleet();
  await at.beat(at.add(A));
  await at.beat(at.add(B, { ability: { nativeSessions: false } }));
  expect(await looks(at)).toMatchObject({ branch: "clear", output: { count: 1, hosts: [{ hostId: A, freeSessions: 0 }] } });
  expect(await looks(at, {}, { open: false })).toMatchObject({ branch: "none", output: { count: 0 } });
  at.hosts[1]!.live.push(live("w1"));
  await at.beat(at.hosts[1]!);
  expect(await looks(at)).toMatchObject({ branch: "clear", output: { count: 1, hosts: [{ hostId: B, freeSessions: 1 }] } });
});

it("[TC-PDAUTO-763] a new host gets work once it has the tag, with the workflow as it was", async () => {
  const at = await openFleet();
  await at.beat(at.add(A));
  const id = await at.save({ tags: ["worker"], maxPerHost: 1 });
  const run = await at.start(id);
  expect([(await at.pick(run)).status, at.asked]).toEqual(["waiting", []]);
  const added = at.add(B, { tags: ["worker"] });
  await at.beat(added);
  expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { hostId: B, opened: true } });
});

it("[TC-PDAUTO-758] who reads the run through a team share is not told of the hosts it opens on", async () => {
  const at = await openFleet();
  const step = { nodeType: "session.pick", output: { opened: true, opening: { hostLabel: "secret" }, openFailed: [{ hostId: "secret" }], sessionName: "flow-1" } };
  await at.beat(at.add(A));
  const run = await at.f.service.getRun(ORG, await at.start(await at.save()));
  const shared = runForSharedReader({ ...run, steps: run.steps.map((one) => (one.nodeType === "session.pick" ? { ...one, output: { ...one.output, ...step.output } } : one)) });
  expect(shared.steps.find(({ nodeType }) => nodeType === "session.pick")?.output).toMatchObject({ opened: true });
  expect(JSON.stringify(shared.steps)).not.toContain("secret");
});
