import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { restAi } from "../automation/ai-rest";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { cleanEngineRuns, flow, ORG, OWNER } from "./engine-run.fixture";
import { alive, live, MINUTE, stopOpenFleets } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";

/** How many sessions use an AI at once, and an AI that failed a moment ago. */
setDefaultTimeout(30_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";
const C = "11111111-1111-4111-8111-000000000003";
const chosen = async (at: AiFleet, runId: string): Promise<unknown[]> => {
  const { status, output } = await at.pick(runId);
  return [status, (output?.ai as { name: string } | undefined)?.name ?? null, (output?.aiPassed as Array<{ name: string; why: string }>).map(({ name, why }) => `${name} ${why}`)];
};
const inUse = async (at: AiFleet, key: string): Promise<number> => (await at.ais.list(ORG)).find((one) => one.key === key)!.inUse;
const resting = async (at: AiFleet, key: string) => (await at.ais.list(ORG)).find((one) => one.key === key)!.resting;

describe("[TC-PDAUTO-811] the sessions that use an AI at once", () => {
  it("[TC-PDAUTO-811] wait for a place on whatever host, or go on to the next AI, as the list says", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 3);
    await at.host(B, 3);
    await at.ai("one", { program: "claude", maxConcurrent: 1 });
    await at.ai("two", { program: "codex" });
    await at.list("waits", ["one", "two"]);
    await at.list("goes", ["one", "two"], { whenBusy: "next" });
    const first = await at.start(await at.flow("waits"));
    const second = await at.start(await at.flow("waits"));
    expect([await chosen(at, first), await chosen(at, second)]).toEqual([["succeeded", "one", []], ["waiting", null, ["one busy"]]]);
    // It holds no session while it waits.
    expect((await at.slots("lease:")).length).toBe(1);
    expect(await chosen(at, await at.start(await at.flow("goes")))).toEqual(["succeeded", "two", ["one busy"]]);
    expect([await inUse(at, "one"), await inUse(at, "two")]).toEqual([1, 1]);
    await at.answered();
    await at.answer(first);
    await at.beat(host);
    expect([await chosen(at, second), await inUse(at, "one")]).toEqual([["succeeded", "one", []], 1]);
  });

  it("[TC-PDAUTO-811] a limit that was lowered puts nobody out, and gives no place before the sessions are below it", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 5);
    const id = await at.ai("one", { program: "claude", maxConcurrent: 3 });
    const workflow = await at.flow("one");
    const runs = [await at.start(workflow), await at.start(workflow), await at.start(workflow)];
    await at.answered();
    await at.ai("one", { program: "claude", maxConcurrent: 1 });
    // The first gives back number 0, and two are left.
    await at.answer(runs[0]!);
    const next = await at.start(workflow);
    expect([(await chosen(at, next))[0], await at.slots("ai:")]).toEqual(["waiting", [`ai:${id}#1`, `ai:${id}#2`]]);
    await at.answer(runs[1]!);
    await at.beat(host);
    expect((await chosen(at, next))[0]).toBe("waiting");
    await at.answer(runs[2]!);
    await at.beat(host);
    expect([(await chosen(at, next))[0], await at.slots("ai:")]).toEqual(["succeeded", [`ai:${id}#0`]]);
  });

  it("[TC-PDAUTO-811] a session that is being opened has its place already, and opens no second one for an AI that is full", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 0);
    host.stuck = true;
    await at.ai("one", { program: "claude", maxConcurrent: 1 });
    const workflow = await at.flow("one", { open: true, maxPerHost: 5 });
    const [first, second] = [await at.start(workflow), await at.start(workflow)];
    expect([(await at.pick(first)).output?.opening, await inUse(at, "one"), at.asked.length]).toEqual([expect.anything(), 1, 1]);
    await at.beat(host);
    expect([await chosen(at, first), (await chosen(at, second))[0], await inUse(at, "one"), at.asked.length]).toEqual([["succeeded", "one", []], "waiting", 1, 1]);
  });

  it("[TC-PDAUTO-811] a session that was opened for the second AI is its own, also when the first can be used again and is full", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 0);
    host.stuck = true;
    const one = await at.ai("one", { program: "claude", maxConcurrent: 1 });
    await at.ai("two", { program: "codex" });
    await at.list("hard", ["one", "two"]);
    await restAi(at.f.slots, { aiId: one, organizationId: ORG, hostId: A, runId: B, why: "start-failed" }, at.f.clock.now);
    const run = await at.start(await at.flow("hard", { open: true, maxPerHost: 2 }));
    expect((await at.pick(run)).output?.opening).toBeDefined();
    await at.ais.rested(ORG, "one");
    await at.f.slots.claimAi({ aiId: one, max: 1 }, { organizationId: ORG, hostId: B, holderId: C, expiresAt: new Date(at.f.clock.now + 30 * MINUTE) });
    await at.beat(host);
    expect([await chosen(at, run), at.asked.length]).toEqual([["succeeded", "two", ["one busy"]], 1]);
  });

  it("[TC-PDAUTO-811] a look before the pick finds nothing free for an AI that is full", async () => {
    const at = await aiFleet();
    await at.host(A, 3);
    await at.ai("one", { program: "claude", maxConcurrent: 1 });
    const { id } = await at.f.service.create(ORG, OWNER, flow([
      { id: "look", type: "session.look", config: { pick: "pick" } }, { id: "pick", type: "session.pick", config: { want: "shell", ai: "one" } }, { id: "go", type: "agent.start" },
      { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } },
    ], [["start", "look"], ["look", "pick"], ["pick", "go"], ["go", "ask"]]));
    const free = async (): Promise<unknown> => (await at.step(await at.start(id), "look")).output?.count;
    expect([await free(), await free()]).toEqual([1, 0]);
  });

  it("[TC-PDAUTO-811] a dry run takes no place, and a place nobody could take leaves nothing held", async () => {
    const at = await aiFleet();
    await at.host(A, 2);
    const id = await at.ai("one", { program: "claude", maxConcurrent: 1 });
    const workflow = await at.flow("one");
    await at.start(workflow, { dryRun: true });
    expect(await at.slots("ai:")).toEqual([]);
    const lease = (n: number) => at.dispatches.lease(ORG, A, { backend: "native", sessionKey: at.hosts[0]!.live[n]!.id }, { id: "owner", name: "Owner", via: "flow" }, MINUTE, null, undefined, { account: "account:x", ai: { aiId: id, max: 1 } });
    await at.f.db.getRepository(AutomationSlot).clear();
    await lease(0);
    await expect(lease(1)).rejects.toMatchObject({ code: "AI_BUSY" });
    await at.f.db.getRepository(AutomationSlot).delete({ resource: `ai:${id}#0` });
    await expect(lease(1)).rejects.toMatchObject({ code: "ACCOUNT_BUSY" });
    expect(await at.slots("")).toEqual(["account:x", expect.stringContaining("lease:")]);
  });
});

describe("[TC-PDAUTO-812] the places after something went wrong", () => {
  it("[TC-PDAUTO-812] a server that starts again has the same count, and a run that goes on keeps its place past the lease's time", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 2);
    await at.ai("one", { program: "claude", maxConcurrent: 1 });
    const workflow = await at.flow("one");
    const run = await at.start(workflow);
    await at.answered();
    at.restarted();
    for (let minute = 0; minute < 40; minute++) await at.sweep();
    await at.beat(host);
    const next = await at.start(workflow);
    expect([await inUse(at, "one"), (await chosen(at, next))[0]]).toEqual([1, "waiting"]);
    await at.answer(run);
    await at.beat(host);
    expect((await chosen(at, next))[0]).toBe("succeeded");
  });

  it("[TC-PDAUTO-812] a place nobody renews ends with its lease, and the next run has it", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 2);
    const id = await at.ai("one", { program: "claude", maxConcurrent: 1 });
    // A server that stopped just after it took them: no step has them.
    await at.dispatches.lease(ORG, A, { backend: "native", sessionKey: host.live[0]!.id }, { id: "owner", name: "Owner", via: "flow" }, 30 * MINUTE, null, undefined, { ai: { aiId: id, max: 1 } });
    await at.beat(host, 25 * MINUTE);
    const run = await at.start(await at.flow("one"));
    expect((await chosen(at, run))[0]).toBe("waiting");
    await at.beat(host, 6 * MINUTE);
    expect([(await chosen(at, run))[0], await at.slots("ai:")]).toEqual(["succeeded", [`ai:${id}#0`]]);
  });

  it("[TC-PDAUTO-812] five runs that fail leave no place, no session and one rest", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 0);
    const id = await at.ai("one", { program: "claude", maxConcurrent: 2 });
    const workflow = await at.flow("one", { open: true, maxPerHost: 2 });
    for (let n = 0; n < 5; n++) {
      const run = await at.start(workflow);
      await at.beat(host);
      await at.answered("START_FAILED");
      expect([(await at.step(run, "go")).code, await at.slots("ai:"), await at.slots("ai-rest:")]).toEqual(["START_FAILED", [], [`ai-rest:${id}/${A}/start-failed`]]);
      await at.ais.rested(ORG, "one");
      await at.beat(host, MINUTE);
      await at.sweep();
    }
    expect([at.asked.length, alive(host).length, await at.slots("ai"), await at.slots("open")]).toEqual([5, 0, [], []]);
  });

  it("[TC-PDAUTO-812] a retry and a continue take a place again, and are refused while others have them all", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 3);
    await at.ai("one", { program: "claude", maxConcurrent: 1 });
    const workflow = await at.flow("one");
    const failed = await at.start(workflow);
    await at.answered("LAUNCH_FAILED");
    expect([(await at.run(failed)).status, await inUse(at, "one")]).toEqual(["failed", 0]);
    // Somebody has it open, so that no other run takes its session.
    host.live[0]!.attached = 1;
    await at.beat(host);
    const other = await at.start(workflow);
    await at.answered();
    const retry = async () => at.f.service.retryStep(ORG, failed, (await at.step(failed, "go")).id, OWNER, (await at.run(failed)).revision);
    const goOn = () => at.f.service.continueRun(ORG, failed, OWNER, { nodeId: "go", confirm: true });
    const refused = { code: "SESSION_TAKEN", details: { reason: "AI_BUSY", nodeId: "pick" } };
    await expect(retry()).rejects.toMatchObject(refused);
    await expect(goOn()).rejects.toMatchObject(refused);
    expect([(await at.slots("lease:")).length, await inUse(at, "one")]).toEqual([1, 1]);
    await at.answer(other);
    await retry();
    await at.settle();
    expect(await inUse(at, "one")).toBe(1);
    await at.answered("LAUNCH_FAILED");
    expect(await inUse(at, "one")).toBe(0);
    await goOn();
    await at.settle();
    await at.answered();
    expect([(await at.slots("lease:")).length, await inUse(at, "one")]).toEqual([1, 1]);
  });
});

describe("[TC-PDAUTO-815] an AI that failed", () => {
  it("[TC-PDAUTO-815] rests ten minutes on that host, then on all once it failed on two, and a person can end that", async () => {
    const at = await aiFleet();
    const hosts = [await at.host(A, 1), await at.host(B, 1), await at.host(C, 1)];
    await at.ai("one", { program: "claude" });
    await at.ai("two", { program: "codex" });
    await at.list("hard", ["one", "two"]);
    const workflow = await at.flow("hard");
    const run = async (code = "START_FAILED"): Promise<unknown> => {
      const id = await at.start(workflow);
      const { output } = await at.pick(id);
      await at.answered(code);
      if (code === "ok") await at.answer(id);
      // A session whose start failed is not free any more.
      for (const host of hosts) host.live = [live(`w${at.f.clock.now}`)];
      for (const host of hosts) await at.beat(host, 1_000);
      return [String(output?.hostId).slice(-1), (output?.ai as { name: string }).name, (output?.aiPassed as unknown[]).length];
    };
    expect(await run()).toEqual(["1", "one", 0]);
    expect(await resting(at, "one")).toMatchObject({ everywhere: false, hosts: [{ hostId: A, why: "start-failed" }] });
    expect(await run("START_TIMEOUT")).toEqual(["2", "one", 0]);
    expect(await resting(at, "one")).toMatchObject({ everywhere: true, hosts: [{ hostId: A }, { hostId: B }] });
    expect(await run("ok")).toEqual(["1", "two", 1]);
    expect((await chosen(at, await at.start(workflow)))[2]).toEqual(["one resting"]);
    expect([await at.ais.rested(ORG, "one"), await resting(at, "one")]).toEqual([expect.objectContaining({ hosts: 2 }), null]);
    expect(await run()).toMatchObject({ 1: "one" });
    await at.beat(hosts[0]!, 10 * MINUTE);
    expect(await resting(at, "one")).toBeNull();
  });

  it("[TC-PDAUTO-815] that fails again while it rests has the time anew, for the later reason", async () => {
    const at = await aiFleet();
    const aiId = await at.ai("one", { program: "claude" });
    const now = at.f.clock.now;
    for (const [minute, why] of [[0, "start-failed"], [4, "start-failed"], [6, "turn-failed"]] as const) await restAi(at.f.slots, { aiId, organizationId: ORG, hostId: A, runId: B, why }, now + minute * MINUTE);
    expect(await at.slots("ai-rest:")).toEqual([`ai-rest:${aiId}/${A}/turn-failed`]);
    expect((await resting(at, "one"))?.hosts).toMatchObject([{ why: "turn-failed", until: new Date(now + 16 * MINUTE).toISOString() }]);
  });

  it("[TC-PDAUTO-815] a turn that ended in a failure is one, a start for another reason and a program of the step's own are not", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 1);
    await at.ai("one", { program: "claude" });
    const own = await at.start(await at.flow("one", {}, { program: "claude" }));
    await at.answered("START_FAILED");
    host.live = [live("w2")];
    await at.beat(host);
    const refused = await at.start(await at.flow("one"));
    await at.answered("LAUNCH_FAILED");
    expect([(await at.run(own)).status, (await at.run(refused)).status, await resting(at, "one")]).toEqual(["failed", "failed", null]);
    host.live = [live("w3")];
    await at.beat(host);
    const { id } = await at.f.service.create(ORG, OWNER, flow([
      { id: "pick", type: "session.pick", config: { want: "shell", ai: "one" } }, { id: "go", type: "agent.start" }, { id: "wait", type: "agent.wait" },
    ], [["start", "pick"], ["pick", "go"], ["go", "wait"]]));
    const run = await at.start(id);
    await at.answered();
    Object.assign(host.live[0]!, { state: "idle", profile: "claude", since: Math.floor(at.f.clock.now / 1000) + 5, ended: "failure" });
    await at.beat(host, 6_000);
    expect((await at.step(run, "wait")).code).toBe("AGENT_TURN_FAILED");
    expect(await resting(at, "one")).toMatchObject({ everywhere: false, hosts: [{ hostId: A, why: "turn-failed", runId: run }] });
  });
});
