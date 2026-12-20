import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import type { WorkflowNode } from "@pdmux/core";

import type { HostView } from "../hosts/host-view";
import { cleanEngineRuns, engineRun, flow, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { pickRowOf } from "./run-leases";
import { WorkflowStep } from "./workflow.entity";

/** A repeat group whose passes pick a session each: every step works in the session of its own pass. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const FIRST = "a1111111-1111-4111-8111-111111111111";
const SECOND = "a2222222-2222-4222-8222-222222222222";
const MINUTE = 60_000;

interface Fleet {
  f: EngineRun;
  /** Goes on past the minute of a pass, once a session can be picked on the hosts `free` only. */
  next(...free: string[]): Promise<void>;
  sent(): unknown[];
  rows(runId: string, nodeId: string): Promise<WorkflowStep[]>;
}

async function fleet(): Promise<Fleet> {
  const free = new Set([FIRST]);
  const view = (id: string): HostView => ({
    id, label: id.slice(0, 2), online: true, enabled: true, tags: [], agentVersion: "0.1.50", capabilities: ["files"], resource: { cpuPct: 5, memPct: 20, load1: 0.1 },
    sessions: free.has(id) ? [{ name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: { state: "shell", source: "process" }, automation: { enabled: true, enabledFrom: "session", lease: null, pending: null } }] : [],
  }) as unknown as HostView;
  const f = await engineRun({
    hosts: { list: async () => [FIRST, SECOND].map(view), getView: async (_organizationId: string, id: string) => view(id), getById: async () => ({ organizationId: ORG }), heartbeatReceivedAt: () => f.clock.now } as never,
  });
  return {
    f,
    async next(...now) {
      free.clear();
      for (const id of now) free.add(id);
      f.clock.now += MINUTE;
      await f.settle();
    },
    sent: () => f.out.filter((one) => one.kind === "exec").map((one) => [one.what.command, one.what.hostId]),
    rows: (runId, nodeId) => f.db.getRepository(WorkflowStep).find({ where: { runId, nodeId }, order: { pass: "ASC" } }),
  };
}

const inside = { group: "loop" };
const pick = (extra: Json = {}): Json => ({ id: "pick", type: "session.pick", config: { want: "shell" }, ...extra });
const command = (id: string, extra: Json = {}, config: Json = {}): Json => ({ id, type: "host.exec", config: { command: id, ...config }, ...extra });
const minute = { id: "minute", type: "delay", config: { ms: MINUTE }, ...inside };
const loop = { id: "loop", type: "repeat", config: { max: 2 } };

describe("a session picked again in each pass", () => {
  it("[TC-PDAUTO-532] is where the steps of that pass work, and the last one is where the steps after the group and the clean-up do", async () => {
    const all = await fleet();
    const { f } = all;
    f.answers.set("after", { exitCode: 2 });
    const { id } = await f.start(flow([
      loop, pick(inside), command("build", inside), minute, command("check", inside),
      command("after", {}, { session: "pick" }), { id: "clean", type: "cleanup.start" }, command("undo", {}, { session: "pick" }),
    ], [["start", "loop"], ["pick", "build"], ["build", "minute"], ["minute", "check"], ["check", "loop"], ["loop", "after", "exhausted"], ["clean", "undo"]]));
    await all.next(SECOND);
    await all.next(FIRST);
    expect(all.sent()).toEqual([["build", FIRST], ["check", FIRST], ["build", SECOND], ["check", SECOND], ["after", SECOND], ["undo", SECOND]]);
    expect((await all.rows(id, "pick")).map((row) => [row.pass, row.output?.hostId])).toEqual([[1, FIRST], [2, SECOND]]);
  });

  it("[TC-PDAUTO-532] is the one this pass lets go of, and the one its approval grants to", async () => {
    const all = await fleet();
    const gate = { id: "gate", type: "approval", config: { title: "Go?", options: [{ id: "ok", label: "Yes", grants: ["push-main"] }, { id: "no", label: "No" }] }, ...inside };
    // Only a person writes a grant.
    const { id: workflowId } = await all.f.service.create(ORG, { ...OWNER, person: true }, flow([loop, pick(inside), minute, gate, { id: "free", type: "lease.release", config: {}, ...inside }],
      [["start", "loop"], ["pick", "minute"], ["minute", "gate"], ["gate", "free", "no"], ["free", "loop"]]));
    const { id } = await all.f.service.runManual(ORG, workflowId, OWNER, {});
    await all.f.settle();
    await all.next(SECOND);
    const asked: unknown[] = [];
    for (const pass of [1, 2]) {
      const gates = await all.rows(id, "gate");
      expect(gates).toHaveLength(pass);
      asked.push((gates.at(-1)?.output?.grantsTo as Json | undefined)?.hostId);
      await all.f.service.decide(ORG, gates.at(-1)!.id, OWNER, "no");
      await all.f.settle();
      await all.next();
    }
    expect(asked).toEqual([FIRST, SECOND]);
    const picks = await all.rows(id, "pick");
    expect((await all.rows(id, "free")).map((row) => row.output)).toEqual(picks.map((row) => ({ released: true, leaseId: row.output?.leaseId })));
  });

  it("[TC-PDAUTO-532] is not the one of the pass before where the pick of this pass found none", async () => {
    const all = await fleet();
    const { id } = await all.f.start(flow([loop, pick({ ...inside, timeoutMs: MINUTE }), command("build", inside, { session: "pick" }), minute],
      [["start", "loop"], ["pick", "build"], ["pick", "build", "failure"], ["build", "minute"], ["minute", "loop"]]));
    await all.next();
    await all.next();
    expect(all.sent()).toEqual([["build", FIRST]]);
    expect((await all.rows(id, "pick")).map((row) => [row.pass, row.status])).toEqual([[1, "succeeded"], [2, "failed"]]);
    expect((await all.rows(id, "build")).at(-1)).toMatchObject({ pass: 2, status: "failed", code: "SESSION_NOT_PICKED" });
  });

  it("[TC-PDAUTO-532] stays the last one where a pass goes round the pick", async () => {
    const all = await fleet();
    const once = { id: "once", type: "condition", config: { left: "{{ repeat.loop.pass }}", op: "eq", right: "1" }, ...inside };
    const { id } = await all.f.start(flow([loop, once, pick(inside), command("build", inside, { session: "pick" }), minute],
      [["start", "loop"], ["once", "pick", "true"], ["once", "build", "false"], ["pick", "build"], ["build", "minute"], ["minute", "loop"]]));
    await all.next(SECOND);
    expect(all.sent()).toEqual([["build", FIRST], ["build", FIRST]]);
    expect(await all.rows(id, "pick")).toHaveLength(1);
  });
});

describe("the sessions of a repeat group's passes", () => {
  const tail = { id: "tail", type: "delay", config: { ms: MINUTE } };
  const after: Array<[string, string, string?]> = [["loop", "free", "exhausted"], ["free", "again"], ["again", "tail"]];
  const release = (id: string, extra: Json = {}): Json => ({ id, type: "lease.release", config: { session: "pick" }, ...extra });

  it("[TC-PDAUTO-552] are all given back by a release after the group, while the run goes on", async () => {
    const all = await fleet();
    const { id } = await all.f.start(flow([loop, pick(inside), minute, release("free"), release("again"), tail], [["start", "loop"], ["pick", "minute"], ["minute", "loop"], ...after]));
    await all.next(SECOND);
    expect(all.f.leases.size).toBe(2);
    await all.next();
    expect((await all.f.run(id)).status).toBe("running");
    expect(all.f.leases.size).toBe(0);
    const [first, second] = (await all.rows(id, "pick")).map((row) => row.output?.leaseId);
    expect((await all.rows(id, "free"))[0]?.output).toEqual({ released: true, leaseId: second, leaseIds: [second, first] });
    // What is given back is given back: a second release has the last one to say so of, as ever.
    expect((await all.rows(id, "again"))[0]?.output).toEqual({ released: false, leaseId: second });
  });

  it("[TC-PDAUTO-552] that a pass gave back itself are not given back again", async () => {
    const all = await fleet();
    const once = { id: "once", type: "condition", config: { left: "{{ repeat.loop.pass }}", op: "eq", right: "1" }, ...inside };
    const { id } = await all.f.start(flow([loop, pick(inside), once, release("own", inside), minute, release("free"), release("again"), tail],
      [["start", "loop"], ["pick", "once"], ["once", "own", "true"], ["once", "minute", "false"], ["own", "minute"], ["minute", "loop"], ...after]));
    expect(all.f.leases.size).toBe(0);
    await all.next(SECOND);
    expect(all.f.leases.size).toBe(1);
    await all.next();
    expect(all.f.leases.size).toBe(0);
    const [, second] = (await all.rows(id, "pick")).map((row) => row.output?.leaseId);
    expect((await all.rows(id, "free"))[0]?.output).toEqual({ released: true, leaseId: second });
  });
});

describe("the pick a step works with", () => {
  const nodes = [{ id: "pick", group: "loop" }, { id: "build", group: "loop" }, { id: "other", group: "second" }, { id: "after" }] as unknown as WorkflowNode[];
  const row = (pass: number, status: string): WorkflowStep => ({ id: `${pass}`, nodeId: "pick", pass, status }) as WorkflowStep;
  const of = (rows: WorkflowStep[], nodeId: string, pass: number): string | null => pickRowOf({ nodes }, rows, "pick", { nodeId, pass })?.id ?? null;

  it("[TC-PDAUTO-532] is its own pass's beside it, an earlier one's only where its pass has none, and the last one's elsewhere", () => {
    // The rows come back in no order.
    const rows = [row(3, "failed"), row(1, "succeeded"), row(2, "succeeded")];
    expect([1, 2, 3, 4].map((pass) => of(rows, "build", pass))).toEqual(["1", "2", null, "2"]);
    expect([of(rows, "other", 1), of(rows, "after", 0)]).toEqual(["2", "2"]);
    expect(of([row(2, "succeeded")], "build", 1)).toBeNull();
  });
});
