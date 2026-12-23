import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { cleanEngineRuns, type Json } from "./engine-run.fixture";
import { alive, live, MINUTE, openFleet, stopOpenFleets, type FakeHost, type OpenFleet } from "./open-session.fixture";
import { WorkflowRun } from "./workflow.entity";

/** What is not forgotten of the sessions runs opened: while their host cannot say, when no step took one, and when others worked in it. */

setDefaultTimeout(30_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const BY = { id: "owner", name: "Owner" };
const ASK: Json = { id: "ask", type: "approval", config: { title: "Hold", options: ["ok", "no", "back", "go", "done"].map((id) => ({ id, label: id })) } };
const AFTER = {
  nodes: [
    ASK, { id: "bad", type: "host.exec", config: { command: "bad", session: "pick" } }, { id: "back", type: "lease.release", config: { session: "pick" } },
    { id: "wait", type: "approval", config: { title: "Later", options: [{ id: "ok", label: "OK" }] } },
    { id: "cli", type: "agent.start", config: { session: "pick", program: "claude", cwd: "/work" } }, { id: "last", type: "host.exec", config: { command: "bad", session: "pick" } },
  ],
  edges: [["pick", "ask"], ["ask", "bad", "no"], ["ask", "back", "back"], ["back", "wait"], ["ask", "cli", "go"], ["cli", "last"]] as Array<[string, string, string?]>,
};

async function fleet(config: Json = {}, extra: Partial<FakeHost> = {}) {
  const at = await openFleet();
  const host = at.add(A, extra);
  await at.known(host);
  await at.beat(host);
  at.f.answers.set("bad", { exitCode: 1 });
  const id = await at.save({ maxPerHost: 1, ...config }, AFTER);
  /** The time passes, with the host still there, and the sweep looks. */
  const wait = async (ms: number): Promise<void> => {
    await at.beat(host, ms);
    await at.sweep();
  };
  return { at, host, id, wait };
}
const cli = async (at: OpenFleet, host: FakeHost): Promise<void> => {
  Object.assign(alive(host)[0]!, { state: "idle", profile: "claude" });
  await at.beat(host);
};
/** A run that failed with an AI CLI in the session it opened. */
async function failed(config: Json = {}) {
  const made = await fleet(config);
  const run = await made.at.start(made.id);
  await cli(made.at, made.host);
  await made.at.answer(run, "no");
  expect(await endsOf(made.at, run)).toEqual(["failed", "kept: in-use", 0, 1]);
  return { ...made, run };
}
const endsOf = async (at: OpenFleet, run: string) => [(await at.run(run)).status, (await at.pick(run)).output?.sessionEnd, at.ended.length, await at.remembered()];
const again = async (at: OpenFleet, id: string): Promise<unknown> => {
  const run = await at.run(id);
  const went = await at.f.engine.retryStep(run, (await at.f.steps(id)).get("bad")!, run.revision, BY).then(() => "went on", (error: { code?: string }) => error.code);
  await at.settle();
  return went;
};

describe("[TC-PDAUTO-794] a report that does not have all native sessions", () => {
  it.each(["silent", "partial"] as const)("[TC-PDAUTO-794] (%s) forgets no session, and it keeps its place", async (list) => {
    const { at, host, id, run, wait } = await failed();
    host.live.push(live("w1", { state: "idle" }));
    host.list = list;
    const next = await at.start(id);
    for (let n = 0; n < 3; n++) await wait(MINUTE);
    expect([await endsOf(at, run), (await at.pick(next)).status, at.asked.length]).toEqual([["failed", "kept: in-use", 0, 1], "waiting", 1]);
    host.list = "whole";
    await wait(DAY);
    expect(await endsOf(at, run)).toEqual(["failed", "ended-late", 1, 0]);
  });

  it.each(["silent", "partial"] as const)("[TC-PDAUTO-794] (%s) does not refuse the retry", async (list) => {
    const { at, host, run } = await failed();
    host.list = list;
    await at.beat(host);
    at.f.answers.set("bad", { exitCode: 0 });
    expect([await again(at, run), (await at.run(run)).status]).toEqual(["went on", "succeeded"]);
  });

  it("[TC-PDAUTO-794] nor does one at the most a report takes, which may be cut", async () => {
    const { at, host, run, wait } = await failed();
    const [ours] = host.live;
    host.live = Array.from({ length: 256 }, (_, n) => live(`w${n}`, { state: "idle" }));
    await wait(MINUTE);
    expect(await endsOf(at, run)).toEqual(["failed", "kept: in-use", 0, 1]);
    host.live = [ours!];
    await wait(MINUTE);
    expect(await endsOf(at, run)).toEqual(["failed", "kept: in-use", 0, 1]);
  });

  it.each(["whole", "old"] as const)("[TC-PDAUTO-794] (%s) one that has the others and not this one says that it is gone, also when its name is another's", async (list) => {
    const { at, host, run, wait } = await failed();
    host.list = list;
    host.live = [live(host.live[0]!.name, { state: "idle" })];
    await wait(MINUTE);
    expect([await endsOf(at, run), await again(at, run)]).toEqual([["failed", "gone", 0, 0], "SESSION_CLOSED"]);
  });

  it("[TC-PDAUTO-794] one that never says so keeps the place for 30 days, and no longer", async () => {
    const { at, host, run, wait } = await failed();
    host.list = "old";
    host.live = [];
    await wait(MINUTE);
    expect(await endsOf(at, run)).toEqual(["failed", "kept: in-use", 0, 1]);
    for (let n = 0; n < 31; n++) await wait(DAY);
    await at.f.slots.expire();
    expect(await at.remembered()).toBe(0);
  });

  it("[TC-PDAUTO-794] a host that was removed gives the place back", async () => {
    const { at, host } = await failed();
    host.list = "silent";
    await at.beat(host);
    at.hosts.splice(0);
    await at.sweep();
    expect(await at.remembered()).toBe(0);
  });
});

describe("[TC-PDAUTO-795] a session that never became ready", () => {
  /** The run gave it up, and ended while it waited for another. */
  async function unready(config: Json = {}) {
    const made = await fleet(config, { opensIn: "program" });
    const run = await made.at.start(made.id);
    for (let n = 0; n < 5; n++) await made.at.beat(made.host, MINUTE / 2);
    expect([(await made.at.pick(run)).output?.opening, alive(made.host).length]).toEqual([undefined, 1]);
    const cancel = async (): Promise<void> => {
      await made.at.f.engine.cancel(await made.at.run(run), BY);
      await made.at.settle();
    };
    return { ...made, run, cancel };
  }

  it("[TC-PDAUTO-795] is ended as long after the run's end as any other, and its place is free", async () => {
    const { at, host, id, wait, cancel } = await unready();
    await wait(30 * HOUR);
    expect([at.ended.length, await at.remembered()]).toEqual([0, 1]);
    await cancel();
    await wait(23 * HOUR);
    expect([at.ended.length, await at.remembered()]).toEqual([0, 1]);
    await wait(HOUR);
    expect([at.ended.length, await at.remembered()]).toEqual([1, 0]);
    expect(at.audits.filter(({ action }) => action === "workflow.session.ended").map(({ metadata }) => metadata)).toMatchObject([{ code: null, reason: "left-too-long" }]);
    host.opensIn = "shell";
    await at.beat(host);
    const next = await at.start(id);
    await at.beat(host);
    expect((await at.pick(next)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-795] also after a run that went on without it and succeeded", async () => {
    const { at, host, run, wait } = await unready({ maxPerHost: 2 });
    host.opensIn = "shell";
    for (let n = 0; n < 6; n++) await at.beat(host, MINUTE / 2);
    expect((await at.pick(run)).status).toBe("succeeded");
    await at.answer(run);
    expect([(await at.run(run)).status, at.ended.length, await at.remembered()]).toEqual(["succeeded", 1, 1]);
    await wait(DAY);
    expect([at.ended.length, await at.remembered()]).toEqual([2, 0]);
  });

  it("[TC-PDAUTO-795] not one that a person typed in or has open, and with 0 none", async () => {
    const typed = await unready();
    await typed.cancel();
    alive(typed.host)[0]!.typedAt = Math.floor(typed.at.f.clock.now / 1000);
    await typed.wait(DAY);
    expect([typed.at.ended, await typed.at.remembered()]).toEqual([[], 0]);
    const open = await unready();
    await open.cancel();
    alive(open.host)[0]!.attached = 1;
    await open.wait(DAY);
    expect([open.at.ended, await open.at.remembered()]).toEqual([[], 1]);
    const never = await unready({ closeLeftAfterHours: 0 });
    await never.cancel();
    await never.wait(8 * DAY);
    expect([never.at.ended, await never.at.remembered()]).toEqual([[], 1]);
  });
});

describe("[TC-PDAUTO-796] another run in a session that the one that opened it gave back", () => {
  /** The first run gives its session back and ends, while the next one starts an AI CLI in it. `other`: one of another workflow. */
  async function lent({ config = {}, other = false }: { config?: Json; other?: boolean } = {}) {
    const made = await fleet({ maxPerHost: 2, ...config });
    const { at, host, id } = made;
    const first = await at.start(id);
    await at.answer(first, "back");
    await at.beat(host, 11 * MINUTE);
    const next = await at.start(other ? await at.save({ maxPerHost: 2 }, AFTER) : id);
    expect((await at.pick(next)).output).toMatchObject({ sessionKey: host.live[0]!.id });
    expect((await at.pick(next)).output?.opened).not.toBe(true);
    await at.f.engine.decide((await at.f.steps(first)).get("wait")!, "ok", BY);
    await at.settle();
    expect((await at.run(first)).status).toBe("succeeded");
    await at.answer(next, "go");
    const step = (await at.f.steps(next)).get("cli")!;
    await at.dispatches.run({ id: step.dispatchId });
    await cli(at, host);
    /** The CLI is there; the step after it fails the run, unless `exitCode` is 0. */
    const over = async (exitCode = 1): Promise<number> => {
      at.f.answers.set("bad", { exitCode });
      await at.dispatches.settle(A, { commandId: step.dispatchId!, code: "ok", message: "", lines: [] });
      await at.f.engine.noteDispatch(await at.dispatches.get("personal:owner", step.dispatchId!));
      await at.settle();
      await at.sweep();
      expect((await at.run(next)).status).toBe(exitCode === 0 ? "succeeded" : "failed");
      return (await at.run(next)).finishedAt!.getTime();
    };
    return { ...made, first, next, over };
  }

  it.each([1, 0])("[TC-PDAUTO-796] of the same workflow (exit code %d): it counts on, and is ended a day after that run", async (exitCode) => {
    const { at, first, over, wait } = await lent();
    await wait(5 * HOUR);
    expect([at.ended.length, await at.remembered()]).toEqual([0, 1]);
    const end = await over(exitCode);
    expect(await endsOf(at, first)).toEqual(["succeeded", "kept: in-use", 0, 1]);
    expect((await at.pick(first)).output?.sessionEndsAt).toBe(new Date(end + DAY).toISOString());
    await wait(23 * HOUR);
    expect(at.ended.length).toBe(0);
    await wait(HOUR);
    expect(await endsOf(at, first)).toEqual(["succeeded", "ended-late", 1, 0]);
  });

  it("[TC-PDAUTO-796] of the same workflow, and a person had it do something since: it is theirs", async () => {
    const { at, host, first, over, wait } = await lent();
    await over();
    await at.send(host, host.live[0]!.id, "mcp");
    await wait(DAY);
    expect(await endsOf(at, first)).toEqual(["succeeded", "kept: typed", 0, 0]);
  });

  it("[TC-PDAUTO-796] of another workflow: it is that one's, as before", async () => {
    const { at, first, over, wait } = await lent({ other: true });
    await over();
    await wait(DAY);
    expect(await endsOf(at, first)).toEqual(["succeeded", "kept: held", 0, 0]);
  });
});

describe("[TC-PDAUTO-799] a session a run gave back with an AI CLI in it before it succeeded", () => {
  async function returned(config: Json = {}) {
    const made = await fleet(config);
    const { at, host, id } = made;
    const run = await at.start(id);
    await cli(at, host);
    await at.answer(run, "back");
    await at.f.engine.decide((await at.f.steps(run)).get("wait")!, "ok", BY);
    await at.settle();
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "kept: in-use", 0, 1]);
    return { ...made, run };
  }

  it("[TC-PDAUTO-799] is ended a day after the run, and its place is free", async () => {
    const { at, host, id, run, wait } = await returned();
    await wait(24 * HOUR - 5 * MINUTE);
    expect(await endsOf(at, run)).toEqual(["succeeded", "kept: in-use", 0, 1]);
    await wait(5 * MINUTE);
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended-late", 1, 0]);
    const next = await at.start(id);
    await at.beat(host);
    expect((await at.pick(next)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-799] not one that a person had do something since, and with 0 none", async () => {
    const used = await returned();
    await used.at.send(used.host, used.host.live[0]!.id, "web");
    await used.wait(DAY);
    expect(await endsOf(used.at, used.run)).toEqual(["succeeded", "kept: typed", 0, 0]);
    const never = await returned({ closeLeftAfterHours: 0 });
    await never.wait(8 * DAY);
    expect(await endsOf(never.at, never.run)).toEqual(["succeeded", "kept: in-use", 0, 1]);
  });
});

describe("[TC-PDAUTO-797] a session a person took over after the run", () => {
  it.each(["web", "mcp"] as const)("[TC-PDAUTO-797] (%s) stays when the run is tried again and succeeds", async (via) => {
    const { at, host, run } = await failed();
    await at.send(host, host.live[0]!.id, via);
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["failed", "kept: typed", 0, 0]);
    at.f.answers.set("bad", { exitCode: 0 });
    expect(await again(at, run)).toBe("went on");
    for (let n = 0; n < 2; n++) await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "kept: typed", 0, 0]);
  });

  it("[TC-PDAUTO-797] also when it is tried again before anything looked", async () => {
    const { at, host, run } = await failed();
    await at.send(host, host.live[0]!.id, "web");
    at.f.clock.now += 5_000;
    at.f.answers.set("bad", { exitCode: 0 });
    expect(await again(at, run)).toBe("went on");
    expect(await endsOf(at, run)).toEqual(["succeeded", "kept: typed", 0, 0]);
  });

  it("[TC-PDAUTO-797] also when the agent that saw them type started again since", async () => {
    const { at, host, run } = await failed();
    host.live[0]!.typedAt = Math.floor(at.f.clock.now / 1000);
    await at.beat(host);
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["failed", "kept: typed", 0, 0]);
    host.live[0]!.typedAt = undefined;
    await at.beat(host);
    at.f.answers.set("bad", { exitCode: 0 });
    expect(await again(at, run)).toBe("went on");
    expect(await endsOf(at, run)).toEqual(["succeeded", "kept: typed", 0, 0]);
  });

  it("[TC-PDAUTO-797] one nobody took over is still ended when the run succeeds in the end", async () => {
    const { at, run } = await failed();
    at.f.answers.set("bad", { exitCode: 0 });
    expect(await again(at, run)).toBe("went on");
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended", 1, 0]);
  });
});

describe("[TC-PDAUTO-798] a session that is not to be ended", () => {
  it("[TC-PDAUTO-798] counts for as long as it is there, also after 30 days, and gives its place back when it is gone", async () => {
    const { at, host, id, run, wait } = await failed({ closeLeftAfterHours: 0 });
    for (let n = 0; n < 65; n++) {
      await wait(DAY);
      await at.f.slots.expire();
    }
    const next = await at.start(id);
    expect([await endsOf(at, run), at.asked.length, (await at.pick(next)).status]).toEqual([["failed", "kept: in-use", 0, 1], 1, "waiting"]);
    host.live = [];
    await wait(MINUTE);
    await at.beat(host);
    expect([at.asked.length, (await at.pick(next)).status]).toEqual([2, "succeeded"]);
    // Nothing keeps the old run's record any more.
    await at.sweep();
    expect(await at.f.db.getRepository(WorkflowRun).countBy({ id: run })).toBe(0);
  });

  it("[TC-PDAUTO-798] on a host that is away for good it is given up after 30 days", async () => {
    const { at, host } = await failed({ closeLeftAfterHours: 0 });
    host.online = false;
    for (let n = 0; n < 31; n++) {
      at.f.clock.now += DAY;
      await at.sweep();
    }
    await at.f.slots.expire();
    expect(await at.f.db.getRepository(AutomationSlot).count()).toBe(0);
  });
});
