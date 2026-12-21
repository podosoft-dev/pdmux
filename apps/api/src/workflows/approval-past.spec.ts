import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { WORKFLOW_APPROVE_SCOPE } from "../mcp/approval-right";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import { mcpOf, workflowRoutes, withKey, type Fixture } from "./workflow-http.fixture";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

/**
 * Whoever may not answer an approval of a run gets past it by no door: the manager who started a run shared with them, and the key
 * that started a run. The real engine and service; a key comes over REST and over MCP.
 */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

type Edges = Array<[string, string, string?]>;
const exec = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });
/** A command that says which way to go by its exit code. */
const choose = (extra: Json = {}): Json => exec("choose", { config: { hostId: HOST, command: "choose", outcomes: [{ name: "ship", when: { exit: 3 } }, { name: "ask", when: { exit: 4 } }, { name: "report", when: { exit: 5 } }] }, ...extra });
const ASKS = { title: "Ship it?", options: [{ id: "ok", label: "Ship" }, { id: "no", label: "Stop" }] };
const gate = (extra: Json = {}): Json => ({ id: "gate", type: "approval", timeoutMs: 60_000, config: ASKS, ...extra });
const slow = (id: string, extra: Json = {}): Json => ({ id, type: "delay", config: { ms: 30_000 }, ...extra });
const loop = (max: number): Json => ({ id: "loop", type: "repeat", config: { max } });
const inside = { group: "loop" };
const ran = (e: EngineRun): unknown[] => e.out.filter((one) => one.kind === "exec").map((one) => one.what.command);

const person = (id: string): WorkflowActor => ({ id, name: id, canManage: true, person: true });
/** `boss` starts every run here; another manager and the owner may answer its approvals. */
const boss = person("boss");
const mayAnswer = [person("other"), person("owner")];
/** The key that starts every run here, and another; both have the approval right. */
const STARTER = "key-1";
const OTHER_KEY = "key-2";

interface Started {
  e: EngineRun;
  id: string;
  revision: number;
}

/** A run of the owner's workflow, started by `boss` through a share and by the key `STARTER`, as it stands. */
async function started(definition: Json, answers: Record<string, number> = {}, hold?: string): Promise<Started> {
  const e = await engineRun();
  for (const [command, exitCode] of Object.entries(answers)) e.answers.set(command, { exitCode });
  if (hold) {
    const exec = e.engine["deps"].exec;
    const run = exec.run.bind(exec);
    exec.run = async (...args) => {
      if (args[2].command !== hold) return run(...args);
      e.held = true;
      return new Promise(() => {});
    };
  }
  const { id: workflowId } = await e.service.create(ORG, person("owner"), definition);
  const { id } = await e.service.runManual(ORG, workflowId, person("owner"), {}, { allowDisabled: true });
  await e.settle();
  await e.db.getRepository(WorkflowRun).update({ id }, { startedById: boss.id, startedViaKeyId: STARTER });
  return { e, id, revision: (await e.run(id)).revision };
}

const stepId = async ({ e, id }: Started, nodeId: string): Promise<string> => (await e.steps(id)).get(nodeId)!.id;
const answer = async (one: Started, option: string): Promise<void> => {
  await one.e.service.decide(ORG, await stepId(one, "gate"), person("owner"), option);
  await one.e.settle();
};

interface Refusal {
  code: string;
  statusCode?: number;
  details?: unknown;
  message?: string;
}
/** The refusal of `act`, or null when it was done. */
async function refusal(one: Started, act: Promise<unknown>): Promise<Refusal | null> {
  const refused = await act.then(() => null, ({ code, statusCode, details, message }: Refusal) => ({ code, statusCode, details, message }));
  await one.e.settle();
  return refused;
}

const skip = async (one: Started, nodeId: string, by: WorkflowActor, branch?: string): Promise<Refusal | null> =>
  refusal(one, one.e.service.skipStep(ORG, one.id, await stepId(one, nodeId), by, (await one.e.run(one.id)).revision, [], branch));

type Edit = Omit<Parameters<EngineRun["service"]["editRun"]>[3], "revision">;
const edit = async (one: Started, by: WorkflowActor, change: Edit): Promise<Refusal | null> =>
  refusal(one, one.e.service.editRun(ORG, one.id, by, { revision: (await one.e.run(one.id)).revision, ...change }));

interface Answered {
  code: string | null;
  details: unknown;
  audited: unknown[];
}
/** What a key asks for at the one door and at the other. */
interface Asking {
  rest: [path: string, body: Json];
  mcp(gateway: ReturnType<typeof mcpOf>): Promise<unknown>;
}

/** One request of a key, with the approval right or without it: the code it was refused with, its details and what was recorded of it. */
async function viaKey(one: Started, keyId: string, approves: boolean, door: "REST" | "MCP", asking: Asking): Promise<Answered> {
  const audited: unknown[] = [];
  if (door === "MCP") {
    const refused = await refusal(one, asking.mcp(mcpOf({ service: one.e.service } as unknown as Fixture, "admin", { keyId, keyName: "laptop", canApprove: approves }, (row) => audited.push(row))));
    return { code: refused?.code ?? null, details: refused?.details, audited };
  }
  const state = { enabled: true, session: {} as Json, admins: new Set(["owner"]) };
  withKey({ state } as unknown as Fixture, keyId, "laptop", approves ? [WORKFLOW_APPROVE_SCOPE] : [], "write");
  const rows: Fixture["audited"] = [];
  const handle = workflowRoutes({ service: one.e.service, engine: one.e.engine, state, audited: rows, auditedBy: [] });
  const [path, body] = asking.rest;
  const answered = await handle(new Request(`http://localhost/workflows/runs/${one.id}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
  const { error } = (await answered.json()) as { error?: { code: string; details?: unknown } };
  await one.e.settle();
  return { code: error?.code ?? null, details: error?.details, audited: rows };
}

/** A skip by a key that has the approval right. */
async function byKey(one: Started, keyId: string, door: "REST" | "MCP", nodeId: string, branch: string | undefined): Promise<Answered> {
  const id = await stepId(one, nodeId);
  const { revision } = await one.e.run(one.id);
  return viaKey(one, keyId, true, door, {
    rest: [`/steps/${id}/skip`, { revision, ...(branch === undefined ? {} : { branch }) }],
    mcp: (gateway) => gateway.workflowStepSkip(one.id, id, revision, branch),
  });
}

describe("[TC-PDAUTO-582] a step is not skipped by a branch around an approval by whoever may not answer it", () => {
  /** `choose` fails. `deploy` is behind the approval on one of its branches, and reached without it by another. */
  const named = (): Json => flow([choose(), gate(), exec("deploy"), exec("note")], [["start", "choose"], ["choose", "deploy", "ship"], ["choose", "gate", "ask"], ["gate", "deploy", "ok"], ["choose", "note", "report"]]);
  const unnamed = (): Json => flow([choose(), gate(), exec("deploy")], [["start", "choose"], ["choose", "deploy"], ["choose", "gate", "ask"], ["gate", "deploy", "ok"]]);
  const WAYS: Array<[string, () => Json, string | undefined]> = [["a branch it names", named, "ship"], ["the success edge, named by nobody", unnamed, undefined]];

  it.each(WAYS)("by %s: not the manager who started the run; another manager and the owner do", async (_way, definition, branch) => {
    const one = await started(definition(), { choose: 2 });
    const refused = await skip(one, "choose", boss, branch);
    expect(refused).toMatchObject({ code: "SKIP_NEEDS_APPROVER", statusCode: 403, details: { nodeId: "choose", approval: "gate", reason: "WORKFLOW_FORBIDDEN" } });
    expect(refused?.message).toStartWith("Skipping choose goes past the approval gate, which this caller may not answer. ");
    expect(await one.e.run(one.id)).toMatchObject({ status: "failed", revision: one.revision });
    expect(ran(one.e)).toEqual(["choose"]);
    for (const by of mayAnswer) {
      const again = await started(definition(), { choose: 2 });
      expect(await skip(again, "choose", by, branch)).toBeNull();
      expect(ran(again.e)).toEqual(["choose", "deploy"]);
    }
  });

  it.each(WAYS)("by %s: not the key that started the run, with the approval right, over REST or MCP, and it is recorded; another such key does", async (_way, definition, branch) => {
    for (const door of ["REST", "MCP"] as const) {
      const one = await started(definition(), { choose: 2 });
      const refused = await byKey(one, STARTER, door, "choose", branch);
      expect(refused).toMatchObject({ code: "SKIP_NEEDS_APPROVER", details: { nodeId: "choose", approval: "gate", reason: "APPROVAL_STARTED_BY_THIS_KEY" } });
      expect(refused.audited).toHaveLength(1);
      expect(refused.audited[0]).toMatchObject(door === "REST"
        ? { action: "workflow.run.skip", target: { id: one.id, metadata: { refused: "SKIP_NEEDS_APPROVER" } } }
        : { tool: "workflow_step_skip", target: { id: one.id }, metadata: { refused: "SKIP_NEEDS_APPROVER" } });
      expect(ran(one.e)).toEqual(["choose"]);
      expect(await byKey(one, OTHER_KEY, door, "choose", branch)).toMatchObject({ code: null });
      expect(ran(one.e)).toEqual(["choose", "deploy"]);
    }
  });

  it("towards the approval, and by a branch that reaches nothing it guards, whoever may change the run does", async () => {
    const asks = await started(named(), { choose: 2 });
    expect(await skip(asks, "choose", boss, "ask")).toBeNull();
    expect((await asks.e.steps(asks.id)).get("gate")?.status).toBe("waiting");
    const notes = await started(named(), { choose: 2 });
    expect(await byKey(notes, STARTER, "REST", "choose", "report")).toMatchObject({ code: null });
    expect(ran(notes.e)).toEqual(["choose", "note"]);
  });

  it("an approval somebody answered in the pass is in nobody's way, as long as the branch leaves the end of its group to the pass", async () => {
    // The other branch asks for another pass, which would ask the approval again.
    const definition = (): Json => flow([loop(2), gate(inside), choose(inside), exec("pack", inside), exec("deploy")], [["start", "loop"], ["gate", "choose", "ok"], ["choose", "loop", "ask"], ["choose", "pack", "report"], ["loop", "deploy", "ship"], ["loop", "deploy", "done"]]);
    const one = await started(definition(), { choose: 2 });
    await answer(one, "ok");
    expect((await one.e.run(one.id)).status).toBe("failed");
    expect(await skip(one, "choose", boss, "ship")).toMatchObject({ code: "SKIP_NEEDS_APPROVER", details: { nodeId: "choose", approval: "gate" } });
    expect(await skip(one, "choose", boss, "report")).toBeNull();
    expect(ran(one.e)).toEqual(["choose", "pack", "deploy"]);
  });
});

describe("[TC-PDAUTO-630] whoever may not answer an approval ends no group that holds it, whatever was answered in the pass", () => {
  /** A yes ends the pass and the run goes on to `deploy`; a no mends it (`after`) and asks again in another pass. */
  const asking = (after: Json[], edges: Edges, yes: Edges = []): Json =>
    flow([loop(3), gate(inside), exec("fix", inside), ...after, exec("deploy"), exec("giveup")], [["start", "loop"], ["gate", "fix", "no"], ["fix", "loop"], ["loop", "deploy"], ["loop", "giveup", "exhausted"], ...edges, ...yes]);
  const check: Json = { id: "check", type: "condition", group: "loop", config: { left: "{{ run.id }}", op: "exists" } };
  /** `first` starts the approval and `steps` beside it. */
  const beside = (steps: Json[], edges: Edges, max = 3): Json =>
    flow([loop(max), exec("first", inside), gate(inside), ...steps, exec("deploy")], [["start", "loop"], ["first", "gate"], ["loop", "deploy"], ...edges]);
  const asksAgain = (id: string): Json => exec(id, { config: { hostId: HOST, command: id, outcomes: [{ name: "again", when: { exit: 3 } }] }, ...inside });

  /** What the group is, the answer, and how the steps in it end. */
  const ANSWERED: Array<[string, () => Json, string, Record<string, number>]> = [
    ["a no that asks for another pass", () => asking([], []), "no", { fix: 1 }],
    ["a no that asks for another pass beside a step nothing follows", () => asking([exec("note", inside)], [["gate", "note", "no"]]), "no", { fix: 1 }],
    ["a no that asks for another pass whatever a later step says", () => flow([loop(3), gate(inside), exec("fix", inside), check, exec("deploy")], [["start", "loop"], ["gate", "fix", "no"], ["fix", "check"], ["check", "loop", "true"], ["check", "loop", "false"], ["loop", "deploy"]]), "no", { fix: 1 }],
    ["a no that leaves the group another way", () => flow([loop(3), gate(inside), exec("fix", inside), check, exec("deploy"), exec("giveup")], [["start", "loop"], ["gate", "fix", "no"], ["fix", "check"], ["check", "loop", "true"], ["loop", "deploy"], ["loop", "giveup", "false"]]), "no", { fix: 1 }],
    ["a no without a line, beside a step that always asks for another pass", () => beside([exec("fix", inside), exec("giveup")], [["first", "fix"], ["fix", "loop"], ["loop", "deploy", "ok"], ["loop", "giveup", "exhausted"]]), "no", { fix: 1 }],
    ["a no after which a step has asked for another pass", () => flow([loop(3), gate(inside), asksAgain("fix"), exec("side", inside), exec("deploy"), exec("giveup")], [["start", "loop"], ["gate", "fix", "no"], ["gate", "side", "no"], ["fix", "loop", "again"], ["loop", "deploy"], ["loop", "giveup", "exhausted"]]), "no", { fix: 3, side: 1 }],
    ["a no to a step that leads there when it fails", () => beside([exec("side", inside), exec("undo")], [["first", "side"], ["loop", "undo", "no"], ["undo", "deploy", "failure"]]), "no", { side: 1 }],
    ["a no that leads there as well", () => flow([loop(3), gate(inside), exec("build", inside), exec("fix", inside), exec("deploy")], [["start", "loop"], ["gate", "build", "ok"], ["gate", "fix", "no"], ["loop", "deploy"]]), "no", { fix: 1 }],
    ["a yes", () => asking([exec("build", inside)], [["gate", "build", "ok"]]), "ok", { build: 1 }],
    ["a yes whose step may ask for another pass or end it", () => asking([choose(inside)], [["choose", "loop", "ask"]], [["gate", "choose", "ok"]]), "ok", { choose: 2 }],
    ["a yes that leaves the group to the same step", () => flow([loop(3), gate(inside), choose(inside), exec("deploy")], [["start", "loop"], ["gate", "choose", "ok"], ["gate", "loop", "no"], ["choose", "loop", "ask"], ["choose", "loop", "report"], ["loop", "deploy"], ["loop", "deploy", "ship"]]), "ok", { choose: 2 }],
  ];

  /** What each of the callers who may not answer is told when they skip `nodeId` by `branch`, in a run of their own, and what ran after it. */
  async function withoutRight(make: () => Promise<Started>, nodeId: string, branch?: string): Promise<Array<[string | null, unknown[]]>> {
    const callers = [
      async (one: Started) => (await skip(one, nodeId, boss, branch))?.code ?? null,
      async (one: Started) => (await byKey(one, STARTER, "REST", nodeId, branch)).code,
      async (one: Started) => (await byKey(one, STARTER, "MCP", nodeId, branch)).code,
    ];
    const told: Array<[string | null, unknown[]]> = [];
    for (const go of callers) {
      const one = await make();
      expect((await one.e.run(one.id)).status).toBe("failed");
      const before = ran(one.e).length;
      told.push([await go(one), ran(one.e).slice(before)]);
    }
    return told;
  }
  const times = <T>(one: T): T[] => [one, one, one];
  const answered = (definition: () => Json, ends: Record<string, number>, option: string) => async (): Promise<Started> => {
    const one = await started(definition(), ends);
    await answer(one, option);
    return one;
  };
  /** The same skip by each of those who may. */
  const withRight = (nodeId: string, branch?: string): Array<(one: Started) => Promise<unknown>> => [
    ...mayAnswer.map((by) => (one: Started) => skip(one, nodeId, by, branch)),
    ...(["REST", "MCP"] as const).map((door) => async (one: Started) => (await byKey(one, OTHER_KEY, door, nodeId, branch)).code),
  ];

  it.each(ANSWERED)("the group after %s: not the manager or the key that started the run; whoever may answer does", async (_what, definition, option, ends) => {
    const stopped = answered(definition, ends, option);
    expect(await withoutRight(stopped, "loop")).toEqual(times(["SKIP_NEEDS_APPROVER", []]));
    expect(await skip(await stopped(), "loop", boss)).toMatchObject({ statusCode: 403, details: { nodeId: "loop", approval: "gate", reason: "WORKFLOW_FORBIDDEN" } });
    for (const go of withRight("loop")) {
      const one = await stopped();
      const before = ran(one.e);
      expect(await go(one)).toBeNull();
      expect(ran(one.e)).toEqual([...before, "deploy"]);
    }
  });

  it("a group that nothing follows as well: passing over it would end the run as if its steps had", async () => {
    const stopped = answered(() => flow([loop(3), gate(inside), exec("build", inside)], [["start", "loop"], ["gate", "build", "ok"], ["gate", "loop", "no"]]), { build: 1 }, "ok");
    expect(await withoutRight(stopped, "loop")).toEqual(times(["SKIP_NEEDS_APPROVER", []]));
    for (const go of withRight("loop")) {
      const one = await stopped();
      expect(await go(one)).toBeNull();
      expect((await one.e.run(one.id)).status).toBe("succeeded");
    }
  });

  it("an approval that ran out of time has no answer, also where its `timeout` leads to the same step as a yes", async () => {
    const one = await started(flow([loop(3), gate({ ...inside, timeoutMs: undefined, config: { ...ASKS, timeLimitMinutes: 1 } }), exec("fix", inside), exec("deploy")], [["start", "loop"], ["gate", "fix", "ok"], ["gate", "fix", "timeout"], ["gate", "loop", "no"], ["loop", "deploy"]]), { fix: 1 });
    one.e.clock.now += 120_000;
    await one.e.sweep();
    await one.e.settle();
    expect((await one.e.steps(one.id)).get("gate")).toMatchObject({ status: "succeeded", branch: "timeout", decision: null });
    expect((await one.e.run(one.id)).status).toBe("failed");
    expect(await skip(one, "loop", boss)).toMatchObject({ code: "SKIP_NEEDS_APPROVER", details: { approval: "gate" } });
    expect(ran(one.e)).toEqual(["fix"]);
  });

  it("a step in the group, by a branch that leaves it: after a no as after a yes; whoever may answer does", async () => {
    // `first` starts both: the approval waits while `choose` fails, and the pass ends once somebody answers.
    const leaves = (to: string): Json => beside([exec("fix", inside), choose(inside), ...(to === "deploy" ? [] : [exec(to)])], [["first", "choose"], ["gate", "fix", "no"], ["fix", "loop"], ["choose", "loop", "ask"], ["loop", to, "ship"]]);
    for (const to of ["deploy", "giveup"]) for (const option of ["no", "ok"]) {
      const stopped = answered(() => leaves(to), { choose: 2 }, option);
      expect([to, option, await withoutRight(stopped, "choose", "ship")]).toEqual([to, option, times(["SKIP_NEEDS_APPROVER", []])]);
      const one = await stopped();
      const id = await stepId(one, "choose");
      const { revision } = await one.e.run(one.id);
      // A key without the approval right is asked the same at the door.
      expect(await viaKey(one, OTHER_KEY, false, "REST", { rest: [`/steps/${id}/skip`, { revision, branch: "ship" }], mcp: async () => null })).toMatchObject({ code: "APPROVAL_NEEDS_PERSON", details: { approval: "gate" } });
      for (const go of withRight("choose", "ship")) {
        const again = await stopped();
        expect(await go(again)).toBeNull();
        expect(ran(again.e)).toEqual(["first", "choose", to]);
      }
    }
  });

  it("a step in the group, by a branch that asks for another pass: not in the last one, which ends the group; before it the approval is asked again", async () => {
    const quiet = (max: number) => (): Json => beside([choose(inside), exec("report")], [["first", "choose"], ["choose", "loop", "ask"], ["loop", "report", "done"]], max);
    expect(await withoutRight(answered(quiet(1), { choose: 2 }, "no"), "choose", "ask")).toEqual(times(["SKIP_NEEDS_APPROVER", []]));
    const one = await answered(quiet(1), { choose: 2 }, "no")();
    expect(await skip(one, "choose", mayAnswer[0]!, "ask")).toBeNull();
    expect(ran(one.e)).toEqual(["first", "choose", "deploy"]);
    const two = await answered(quiet(2), { choose: 2 }, "no")();
    expect(await skip(two, "choose", boss, "ask")).toBeNull();
    expect((await two.e.steps(two.id)).get("gate")).toMatchObject({ pass: 2, status: "waiting" });
    expect(ran(two.e)).toEqual(["first", "choose", "first", "choose"]);
  });

  /** What they can do: the failed step itself, so that the pass goes on as its other steps have it. */
  const OPEN: Array<[string, () => Json, Record<string, number>, string, string, unknown[]]> = [
    ["after a yes the group ends, and the run goes on", () => asking([exec("build", inside)], [["gate", "build", "ok"]]), { build: 1 }, "ok", "build", ["deploy"]],
    ["a no that leads there as well does too", () => flow([loop(3), gate(inside), exec("build", inside), exec("fix", inside), exec("deploy")], [["start", "loop"], ["gate", "build", "ok"], ["gate", "fix", "no"], ["loop", "deploy"]]), { fix: 1 }, "no", "fix", ["deploy"]],
    ["after a no that asks for another pass it asks for one", () => asking([], []), { fix: 1 }, "no", "fix", []],
    ["in the last pass the group ends as one that ran out of passes", () => flow([loop(1), gate(inside), exec("fix", inside), exec("deploy"), exec("giveup")], [["start", "loop"], ["gate", "fix", "no"], ["fix", "loop"], ["loop", "deploy"], ["loop", "giveup", "exhausted"]]), { fix: 1 }, "no", "fix", ["giveup"]],
    ["a step that ends quietly leaves the answer its way", () => beside([exec("fix", inside), exec("note", inside)], [["first", "note"], ["gate", "fix", "no"], ["fix", "loop"]]), { note: 1 }, "no", "note", ["fix", "first", "note"]],
    ["after the group has ended, a step behind it", () => flow([loop(3), gate(inside), exec("deploy"), exec("report")], [["start", "loop"], ["gate", "loop", "no"], ["loop", "deploy"], ["deploy", "report"]]), { deploy: 1 }, "ok", "deploy", ["report"]],
  ];
  it.each(OPEN)("passing over the failed step stays open to whoever may change the run: %s", async (_what, definition, ends, option, nodeId, then) => {
    expect(await withoutRight(answered(definition, ends, option), nodeId)).toEqual(times([null, then]));
  });

  it("passing over a failed step that nothing follows lets the pass go on to the approval it had not asked yet", async () => {
    const stopped = (): Promise<Started> => started(flow([loop(3), exec("first", inside), exec("side", inside), exec("build", inside), exec("pack", inside), gate(inside), exec("deploy")], [["start", "loop"], ["first", "side"], ["first", "build"], ["build", "pack"], ["pack", "gate"], ["loop", "deploy"]]), { side: 1 });
    expect(await withoutRight(stopped, "side")).toEqual(times([null, ["pack"]]));
    const one = await stopped();
    expect((await one.e.steps(one.id)).has("gate")).toBe(false);
    const id = await stepId(one, "side");
    const { revision } = await one.e.run(one.id);
    // A key without the approval right does as well.
    expect((await viaKey(one, OTHER_KEY, false, "REST", { rest: [`/steps/${id}/skip`, { revision }], mcp: async () => null })).code).toBeNull();
    expect((await one.e.steps(one.id)).get("gate")?.status).toBe("waiting");
    expect(ran(one.e)).toEqual(["first", "side", "build", "pack"]);
  });

  it("an approval in no group leads on by the answer it got and by no other, whoever passes over the step beside it", async () => {
    // `choose` ends after the approval was answered, and leads to what neither answer does.
    const open = (): Json => flow([gate(), slow("wait"), choose(), exec("deploy"), exec("note"), exec("pack")], [["start", "gate"], ["start", "wait"], ["wait", "choose"], ["gate", "deploy", "ok"], ["gate", "note", "no"], ["choose", "pack"]]);
    for (const [option, by] of [["no", "note"], ["ok", "deploy"]] as const) {
      const stopped = async (): Promise<Started> => {
        const one = await answered(open, { choose: 2 }, option)();
        one.e.clock.now += 30_000;
        await one.e.settle();
        expect(ran(one.e)).toEqual([by, "choose"]);
        return one;
      };
      expect(await withoutRight(stopped, "choose")).toEqual(times([null, ["pack"]]));
    }
  });
});

describe("[TC-PDAUTO-631] an approval with an answer that grants a permission is gone past by a person only", () => {
  const pick: Json = { id: "pick", type: "session.pick", config: { want: "shell" } };
  /** One of its two answers grants something. */
  const grants = (extra: Json = {}): Json => gate({ config: { ...ASKS, session: "pick", options: [{ id: "ok", label: "Ship", grants: ["push-main"] }, { id: "no", label: "Stop" }] }, ...extra });
  const grouped = (): Json => flow([pick, loop(2), exec("first", inside), grants(inside), exec("last", inside), exec("deploy")], [["start", "pick"], ["pick", "loop"], ["first", "gate"], ["gate", "last", "ok"], ["gate", "loop", "no"], ["last", "loop"], ["loop", "deploy"]]);
  const around = (): Json => flow([pick, choose(), grants(), exec("deploy")], [["start", "pick"], ["pick", "choose"], ["choose", "deploy", "ship"], ["choose", "gate", "ask"], ["gate", "deploy", "ok"]]);
  const WAYS: Array<[string, () => Json, string, string, string | undefined]> = [["the group that holds it", grouped, "first", "loop", undefined], ["an earlier step by a branch around it", around, "choose", "choose", "ship"]];

  it.each(WAYS)("%s: not another key with the approval right, over REST or MCP, and it is recorded; a person does", async (_what, definition, fails, nodeId, branch) => {
    for (const door of ["REST", "MCP"] as const) {
      const one = await started(definition(), { [fails]: 2 });
      const refused = await byKey(one, OTHER_KEY, door, nodeId, branch);
      expect(refused).toMatchObject({ code: "SKIP_NEEDS_APPROVER", details: { nodeId, approval: "gate", reason: "APPROVAL_GRANT_NEEDS_PERSON" } });
      expect(refused.audited).toHaveLength(1);
      expect(JSON.stringify(refused.audited[0])).toContain('"refused":"SKIP_NEEDS_APPROVER"');
      expect(ran(one.e)).toEqual([fails]);
    }
    for (const by of mayAnswer) {
      const one = await started(definition(), { [fails]: 2 });
      expect(await skip(one, nodeId, by, branch)).toBeNull();
      expect(ran(one.e)).toEqual([fails, "deploy"]);
    }
  });

  it("the answer itself: the key is refused for the same reason, and gives the one that grants nothing", async () => {
    const one = await started(grouped());
    const key: WorkflowActor = { id: "owner", name: "Owner", canManage: true, viaKey: { id: OTHER_KEY, name: "laptop" } };
    expect((await refusal(one, one.e.service.decide(ORG, await stepId(one, "gate"), key, "ok")))?.code).toBe("APPROVAL_GRANT_NEEDS_PERSON");
    expect(await refusal(one, one.e.service.decide(ORG, await stepId(one, "gate"), key, "no"))).toBeNull();
  });

  it("an edit that changes what it guards: not by a key at the service either; a person makes it", async () => {
    const before: Edit = { action: "insert", nodeId: "deploy", position: "before", node: { type: "host.exec", config: { hostId: HOST, command: "extra" } } };
    const ahead = (): Json => flow([pick, slow("wait"), grants(), exec("deploy")], [["start", "pick"], ["pick", "wait"], ["wait", "gate"], ["gate", "deploy", "ok"]]);
    const key: WorkflowActor = { id: "owner", name: "Owner", canManage: true, viaKey: { id: OTHER_KEY, name: "laptop" } };
    expect(await edit(await started(ahead()), key, before)).toMatchObject({ code: "EDIT_NEEDS_APPROVER", details: { approval: "gate", reason: "APPROVAL_GRANT_NEEDS_PERSON" } });
    expect(await edit(await started(ahead()), person("other"), before)).toBeNull();
  });
});

describe("[TC-PDAUTO-582] a run is not edited past an approval by whoever may not answer it", () => {
  /** The run waits at `wait`; the approval is still ahead of it. */
  const ANSWERED: Edges = [["gate", "deploy", "ok"]];
  const ahead = (edges = ANSWERED): Json => flow([slow("wait"), gate(), exec("deploy")], [["start", "wait"], ["wait", "gate"], ...edges]);
  const update = (nodeId: string, node: Json): Edit => ({ action: "update", nodeId, node });
  const before = (nodeId: string): Edit => ({ action: "insert", nodeId, position: "before", node: { type: "host.exec", config: { hostId: HOST, command: "extra" } } });
  const PAST: Array<[string, Edit, Edges]> = [
    ["takes the approval out", { action: "delete", nodeId: "gate" }, [["gate", "deploy"]]],
    ["swaps what its answers do", update("gate", { config: { ...ASKS, options: [{ id: "ok", label: "Stop" }, { id: "no", label: "Ship" }] }, timeoutMs: 60_000 }), ANSWERED],
    ["names somebody else to answer it", update("gate", { config: { ...ASKS, approvers: ["friend"] }, timeoutMs: 60_000 }), ANSWERED],
    ["goes on when nobody answers in time", update("gate", { config: ASKS, timeoutMs: 1_000, onError: "continue" }), ANSWERED],
    ["leads its answer to another step", before("deploy"), ANSWERED],
  ];

  it.each(PAST)("one that %s: not the manager who started the run; another manager and the owner do", async (_what, change, edges) => {
    const one = await started(ahead(edges));
    const refused = await edit(one, boss, change);
    expect(refused).toMatchObject({ code: "EDIT_NEEDS_APPROVER", statusCode: 403, details: { nodeId: change.nodeId, approval: "gate", reason: "WORKFLOW_FORBIDDEN" } });
    expect(refused?.message).toMatch(/^It .*the approval gate, which this caller may not answer\. /);
    expect(await one.e.run(one.id)).toMatchObject({ status: "running", revision: one.revision, definition: null });
    for (const by of mayAnswer) expect(await edit(await started(ahead(edges)), by, change)).toBeNull();
  });

  it.each([
    ["names who answers it", { ...ASKS, approvers: ["friend"] }],
    ["grants a permission", { ...ASKS, session: "pick", options: [{ id: "ok", label: "Ship", grants: ["push-main"] }, { id: "no", label: "Stop" }] }],
  ])("one that puts an approval of its own, which %s, between the approval and what follows it: not the manager who started the run", async (_what, config) => {
    const definition = (): Json => flow([{ id: "pick", type: "session.pick", config: { want: "shell" } }, slow("wait"), gate(), exec("deploy"), exec("pack")], [["start", "pick"], ["pick", "wait"], ["wait", "gate"], ["gate", "deploy", "ok"], ["deploy", "pack"]]);
    const between: Edit = { action: "insert", nodeId: "deploy", position: "before", node: { type: "approval", config } };
    const one = await started(definition());
    expect(await edit(one, boss, between)).toMatchObject({ code: "EDIT_NEEDS_APPROVER", details: { nodeId: "deploy", approval: "gate" } });
    expect(await one.e.run(one.id)).toMatchObject({ revision: one.revision, definition: null });
    // Further on, such an approval is theirs to add.
    expect(await edit(one, boss, { ...between, nodeId: "pack" })).toBeNull();
  });

  it.each([true, false])("a key's, with the approval right or without it (%p), is refused at either door before the service, and recorded", async (approves) => {
    for (const door of ["REST", "MCP"] as const) {
      const one = await started(ahead());
      const change = before("deploy");
      const refused = await viaKey(one, STARTER, approves, door, { rest: ["/edits", { revision: one.revision, ...change }], mcp: (gateway) => gateway.workflowRunEdit(one.id, { revision: one.revision, ...change }) });
      expect(refused).toMatchObject({ code: "APPROVAL_NEEDS_PERSON", details: { approval: "gate" } });
      expect(refused.audited).toHaveLength(1);
      expect(refused.audited[0]).toMatchObject(door === "REST"
        ? { action: "workflow.run.insert", target: { id: one.id, metadata: { nodeId: "deploy", refused: "APPROVAL_NEEDS_PERSON" } } }
        : { tool: "workflow_run_edit", target: { id: one.id }, metadata: { nodeId: "deploy", refused: "APPROVAL_NEEDS_PERSON" } });
    }
  });

  it("one that leaves the approval as it is, whoever may change the run makes it", async () => {
    const one = await started(ahead());
    expect(await edit(one, boss, update("deploy", { config: { hostId: HOST, command: "deploy --slow" } }))).toBeNull();
    expect(await edit(one, boss, { action: "insert", nodeId: "deploy", position: "after", node: { type: "approval", config: { ...ASKS, approvers: [] } } })).toBeNull();
    one.e.clock.now += 30_000;
    await one.e.settle();
    expect((await one.e.steps(one.id)).get("gate")?.status).toBe("waiting");
  });

  it("an approval somebody answered is in nobody's way, unless another pass asks it again", async () => {
    /** The approval is asked at once, and what follows it waits for `build` as well. */
    const beside = (group: Json, around: Json[], edges: Edges): Json => flow([...around, gate(group), slow("build", group), exec("last", group)], edges);
    const outside = (): Json => beside({}, [], [["start", "gate"], ["start", "build"], ["gate", "last", "ok"], ["build", "last"]]);
    const grouped = (max: number): Json => beside(inside, [loop(max), exec("first", inside)], [["start", "loop"], ["first", "gate"], ["first", "build"], ["gate", "last", "ok"], ["build", "last"], ["last", "loop"]]);
    for (const [definition, after] of [[outside(), null], [grouped(1), null], [grouped(2), "EDIT_NEEDS_APPROVER"]] as const) {
      const one = await started(definition);
      expect((await edit(one, boss, before("last")))?.code).toBe("EDIT_NEEDS_APPROVER");
      await answer(one, "ok");
      expect((await edit(one, boss, before("last")))?.code ?? null).toBe(after);
    }
  });
});

describe("[TC-PDAUTO-582] a step is not skipped by a branch that leads to an approval its group then does not come to", () => {
  it("as a step beside it has left the group by another one: not by the manager who started the run; another manager and the owner do", async () => {
    const definition = (): Json => flow([loop(1), exec("first", inside), { ...choose(inside), id: "check" },
      exec("side", { ...inside, config: { hostId: HOST, command: "side", outcomes: [{ name: "ask", when: { exit: 4 } }] } }), gate(), exec("deploy")],
      [["start", "loop"], ["first", "check"], ["first", "side"], ["loop", "deploy", "ship"], ["loop", "gate", "ask"], ["loop", "gate", "failure"], ["gate", "deploy", "ok"]]);
    /** `check` has ended by `ship`; `side` is one a person has to look at. */
    const stopped = async (): Promise<Started> => {
      const one = await started(definition(), { choose: 3 }, "side");
      const steps = await one.e.steps(one.id);
      expect(steps.get("check")).toMatchObject({ status: "succeeded", branch: "ship" });
      expect(steps.get("side")?.status).toBe("waiting");
      await one.e.db.getRepository(WorkflowStep).update({ id: await stepId(one, "side") }, { status: "needs-attention" });
      await one.e.db.getRepository(WorkflowRun).update({ id: one.id }, { status: "needs-attention" });
      return one;
    };
    const one = await stopped();
    expect(await skip(one, "side", boss, "failure")).toMatchObject({ code: "SKIP_NEEDS_APPROVER", details: { nodeId: "side", approval: "gate" } });
    for (const by of mayAnswer) {
      const theirs = await stopped();
      expect(await skip(theirs, "side", by, "failure")).toBeNull();
      expect((await theirs.e.steps(theirs.id)).has("gate")).toBe(false);
      expect(ran(theirs.e)).toContain("deploy");
    }
  });
});

describe("[TC-PDAUTO-582] an edit after the answer leads the run nowhere the answer did not, for whoever may not give it", () => {
  /** A command whose result is the branch `name`. */
  const says = (name: string): Json => ({ config: { hostId: HOST, command: "side", outcomes: [{ name, when: { exit: 0 } }] } });
  const update = (nodeId: string, node: Json): Edit => ({ action: "update", nodeId, node });
  const insert = (nodeId: string, position: "before" | "after", node: Json): Edit => ({ action: "insert", nodeId, position, node: { type: "host.exec", ...node } });
  /** `side` has not started when the approval is answered, in the only pass there is. */
  const grouped = (ways: Edges): Json => flow([loop(1), exec("first", inside), gate(inside), slow("wait", inside), exec("side", inside), exec("deploy"), exec("report"), exec("stop")],
    [["start", "loop"], ["first", "gate"], ["first", "wait"], ["wait", "side"], ["loop", "deploy", "ok"], ...ways]);
  const QUIET: Edges = [["loop", "report", "done"], ["report", "stop"]];
  const LEAVES: Edges = [["loop", "report", "no"], ["report", "stop"]];
  /** No group: what a step says leads on by the workflow's default for that branch. */
  const outside = (): Json => ({ ...flow([gate(), slow("wait"), exec("side"), exec("deploy"), slow("pause"), exec("stop")], [["start", "gate"], ["start", "wait"], ["wait", "side"], ["gate", "deploy", "ok"], ["gate", "pause", "no"], ["pause", "stop"]]), defaults: { any: { ok: "deploy" } } });
  /** Runs what is left and says whether `deploy` ran. */
  const deployed = async (one: Started): Promise<boolean> => {
    one.e.clock.now += 30_000;
    await one.e.settle();
    return ran(one.e).includes("deploy");
  };

  it.each([
    ["a step beside the approval ends by the group's way for the other answer", () => grouped(QUIET), update("side", says("ok"))],
    ["a new step beside it does", () => grouped(QUIET), insert("side", "after", says("ok"))],
    ["a step beside it ends by the default for the other answer, in no group", outside, update("side", says("ok"))],
    ["a step behind the answer does", outside, update("stop", says("ok"))],
  ] as Array<[string, () => Json, Edit]>)("after a no, so that %s: not the manager who started the run; another manager and the owner do", async (_what, definition, change) => {
    const one = await started(definition());
    await answer(one, "no");
    const { revision } = await one.e.run(one.id);
    expect(await edit(one, boss, change)).toMatchObject({ code: "EDIT_NEEDS_APPROVER", statusCode: 403, details: { nodeId: change.nodeId, approval: "gate", reason: "WORKFLOW_FORBIDDEN" } });
    expect(await one.e.run(one.id)).toMatchObject({ revision, definition: null });
    expect(await deployed(one)).toBe(false);
    for (const by of mayAnswer) {
      const theirs = await started(definition());
      await answer(theirs, "no");
      expect(await edit(theirs, by, change)).toBeNull();
      expect(await deployed(theirs)).toBe(true);
    }
  });

  it("keeps the first branch when the approval itself already ended the pass", async () => {
    for (const by of [boss, ...mayAnswer]) {
      const one = await started(grouped(LEAVES));
      await answer(one, "no");
      const result = await edit(one, by, update("side", says("ok")));
      if (by === boss) expect(result?.code).toBe("EDIT_NEEDS_APPROVER");
      else expect(result).toBeNull();
      expect(await deployed(one)).toBe(false);
      expect(ran(one.e)).toContain("report");
      expect(ran(one.e)).not.toContain("side");
    }
  });

  it.each([
    ["does something else", () => grouped(QUIET), update("side", { config: { hostId: HOST, command: "side --slow" } })],
    ["says something nothing follows", () => grouped(QUIET), update("side", says("fine"))],
    ["goes as the answer did", () => grouped(LEAVES), update("side", says("no"))],
    ["comes before the step the other answer leads to", () => grouped(QUIET), insert("deploy", "before", { config: { hostId: HOST, command: "pack" } })],
    ["is taken out", () => grouped(QUIET), { action: "delete", nodeId: "side" }],
    ["follows the group", () => grouped(QUIET), insert("report", "after", { config: { hostId: HOST, command: "pack" } })],
    ["is in no group, and does something else", outside, update("side", { config: { hostId: HOST, command: "side --slow" } })],
    ["follows the answer, and does something else", outside, update("stop", { config: { hostId: HOST, command: "stop --slow" } })],
  ] as Array<[string, () => Json, Edit]>)("after a no, a step that %s: whoever may change the run makes it so", async (_what, definition, change) => {
    const one = await started(definition());
    await answer(one, "no");
    expect(await edit(one, boss, change)).toBeNull();
    expect(await deployed(one)).toBe(false);
  });

  it("after a yes, a way to what the yes leads to is open to whoever may change the run", async () => {
    const one = await started(outside());
    await answer(one, "ok");
    expect(await edit(one, boss, update("side", says("ok")))).toBeNull();
    expect(await deployed(one)).toBe(true);
  });
});

describe("[TC-PDAUTO-582] a run is continued past no approval nobody answered, whoever asks", () => {
  const carryOn = (one: Started, nodeId: string, by: WorkflowActor): Promise<Refusal | null> => refusal(one, one.e.service.continueRun(ORG, one.id, by, { nodeId, confirm: true }));
  const key: WorkflowActor = { id: "owner", name: "Owner", canManage: true, viaKey: { id: STARTER, name: "laptop" } };

  it("a step behind the approval is not one the ended run had come to, so nobody starts there; from the approval on it is asked again", async () => {
    const one = await started(flow([exec("build"), gate(), exec("deploy"), exec("pack")], [["start", "build"], ["start", "gate"], ["gate", "deploy", "ok"], ["deploy", "pack"], ["build", "pack"]]));
    one.e.clock.now += 120_000;
    await one.e.sweep();
    await one.e.settle();
    expect((await one.e.run(one.id)).status).toBe("failed");
    for (const by of [boss, key, ...mayAnswer]) {
      for (const nodeId of ["deploy", "pack"]) expect((await carryOn(one, nodeId, by))?.code).toBe("CONTINUE_NOT_READY");
      // Nor is it left out by starting beside it.
      expect((await carryOn(one, "build", by))?.code).toBe("CONTINUE_BRANCH_OPEN");
    }
    expect(await carryOn(one, "gate", boss)).toBeNull();
    const [, next] = await one.e.runsOf((await one.e.run(one.id)).workflowId);
    expect(next).toMatchObject({ trigger: "continue", startedById: "boss" });
    expect((await one.e.steps(next!.id)).get("gate")?.status).toBe("waiting");
    expect(ran(one.e)).toEqual(["build"]);
  });

  it("a run that went another way than the approval's is continued from there as before", async () => {
    const one = await started(flow([choose(), gate(), exec("deploy")], [["start", "choose"], ["choose", "deploy", "ship"], ["choose", "gate", "ask"], ["gate", "deploy", "ok"]]), { choose: 3, deploy: 1 });
    expect((await one.e.run(one.id)).status).toBe("failed");
    expect(await carryOn(one, "deploy", boss)).toBeNull();
    expect(await carryOn(one, "deploy", key)).toBeNull();
    expect(ran(one.e)).toEqual(["choose", "deploy", "deploy", "deploy"]);
  });
});

describe("[TC-PDAUTO-632] a run that still waits for its start approval has not ended, so nobody continues it", () => {
  it("and everybody hears that, with nothing recorded", async () => {
    const one = await started(flow([exec("build"), gate(), exec("deploy")], [["start", "build"], ["build", "gate"], ["gate", "deploy", "ok"]], { requireStartApproval: true }));
    expect((await one.e.run(one.id)).status).toBe("pending");
    for (const nodeId of ["build", "deploy"]) {
      const asks: Asking = { rest: ["/continue", { nodeId, confirm: true }], mcp: (gateway) => gateway.workflowRunContinue(one.id, nodeId, true) };
      const plans: Asking = { ...asks, mcp: (gateway) => gateway.workflowRunContinuePlan(one.id, nodeId) };
      for (const by of [boss, ...mayAnswer]) {
        expect(await refusal(one, one.e.service.continueRun(ORG, one.id, by, { nodeId, confirm: true }))).toMatchObject({ code: "RUN_NOT_FINISHED", statusCode: 409, details: { status: "pending" } });
      }
      for (const [keyId, approves] of [[STARTER, true], [STARTER, false], [OTHER_KEY, true], [OTHER_KEY, false]] as const) {
        for (const [door, wanted] of [["REST", asks], ["MCP", asks], ["MCP", plans]] as const) {
          expect(await viaKey(one, keyId, approves, door, wanted)).toEqual({ code: "RUN_NOT_FINISHED", details: { status: "pending" }, audited: [] });
        }
      }
    }
    expect(await one.e.runsOf((await one.e.run(one.id)).workflowId)).toHaveLength(1);
  });
});

describe("[TC-PDAUTO-582] what goes past no approval is open to whoever may change the run", () => {
  it("pausing, resuming and stopping the run, and asking again", async () => {
    const one = await started(flow([gate(), exec("deploy")], [["start", "gate"], ["gate", "deploy", "ok"]]));
    const { service } = one.e;
    const revision = async (): Promise<number> => (await one.e.run(one.id)).revision;
    expect(await refusal(one, service.pauseRun(ORG, one.id, boss, await revision()))).toBeNull();
    expect(await refusal(one, service.resumeRun(ORG, one.id, boss, await revision()))).toBeNull();
    one.e.clock.now += 120_000;
    await one.e.sweep();
    await one.e.settle();
    expect(await refusal(one, service.retryStep(ORG, one.id, await stepId(one, "gate"), boss, await revision()))).toBeNull();
    expect((await one.e.steps(one.id)).get("gate")?.status).toBe("waiting");
    expect(await refusal(one, service.cancelRun(ORG, one.id, boss))).toBeNull();
    expect((await one.e.run(one.id)).status).toBe("cancelled");
    expect(ran(one.e)).toEqual([]);
  });

  it("stopping the clean-up of the run they stopped", async () => {
    const one = await started(flow([gate(), exec("deploy"), { id: "clean", type: "cleanup.start" }, slow("tidy"), exec("wipe")], [["start", "gate"], ["gate", "deploy", "ok"], ["clean", "tidy"], ["tidy", "wipe"]]));
    expect(await refusal(one, one.e.service.cancelRun(ORG, one.id, boss))).toBeNull();
    expect((await one.e.run(one.id)).cleanupStatus).toBe("running");
    expect(await refusal(one, one.e.service.stopCleanup(ORG, one.id, boss))).toBeNull();
    expect((await one.e.run(one.id)).cleanupStatus).toBe("cancelled");
    expect(ran(one.e)).toEqual([]);
  });
});

describe("[TC-PDAUTO-583] a run nobody let start is continued only by whoever could answer its start approval", () => {
  const WEEK = 7 * 24 * 60 * 60_000;
  const line = (extra: Json = {}): Json => flow([exec("build"), exec("pack")], [["start", "build"], ["build", "pack"]], extra);
  const hook = { trigger: { type: "trigger.webhook" } };
  /** Asks before every start: what a person or a key started waits as well. */
  const everyStart = { requireStartApproval: true };
  const key: WorkflowActor = { id: "owner", name: "Owner", canManage: true, viaKey: { id: STARTER, name: "laptop" } };

  /** A run as a webhook makes it: nobody started it. */
  async function delivered(definition: Json, answers: Record<string, number> = {}): Promise<Started> {
    const e = await engineRun();
    for (const [command, exitCode] of Object.entries(answers)) e.answers.set(command, { exitCode });
    const { id: workflowId } = await e.service.create(ORG, person("owner"), definition);
    const { token } = await e.service.rotateWebhook(ORG, workflowId, person("owner"));
    const { run } = await e.service.receiveWebhook(token, new Headers(), "{}", async () => true);
    await e.settle();
    return { e, id: run.id, revision: run.revision };
  }
  const sayToStart = async (one: Started, option: "approve" | "reject"): Promise<void> => {
    await one.e.service.decide(ORG, await stepId(one, "start"), person("owner"), option);
    await one.e.settle();
  };
  /** The three ways such a run ends, and the code it ends with. */
  const ENDS: Array<[string, string, (one: Started) => Promise<unknown>]> = [
    ["was rejected", "START_REJECTED", (one) => sayToStart(one, "reject")],
    ["ran out of time", "START_APPROVAL_EXPIRED", async ({ e }) => { e.clock.now += WEEK + 60_000; await e.sweep(); }],
    ["was still open when the run was cancelled", "CANCELLED", async (one) => one.e.service.cancelRun(ORG, one.id, person("owner"))],
  ];
  const neverStarted = async (one: Started, end: (one: Started) => Promise<unknown>, code: string): Promise<Started> => {
    expect((await one.e.run(one.id)).status).toBe("pending");
    await end(one);
    await one.e.settle();
    expect(await one.e.run(one.id)).toMatchObject({ status: "cancelled", code });
    expect(ran(one.e)).toEqual([]);
    return one;
  };
  const runsOf = async (one: Started): Promise<WorkflowRun[]> => one.e.runsOf((await one.e.run(one.id)).workflowId);
  const carryOn = (one: Started, by: WorkflowActor, nodeId = "build"): Promise<Refusal | null> => refusal(one, one.e.service.continueRun(ORG, one.id, by, { nodeId, confirm: true }));
  const asking = (one: Started, nodeId = "build"): Asking => ({ rest: ["/continue", { nodeId, confirm: true }], mcp: (gateway) => gateway.workflowRunContinue(one.id, nodeId, true) });

  it.each(ENDS)("its start approval %s: no key without the approval right, over REST or MCP, nor the plan of it, and it is recorded", async (_how, code, end) => {
    const one = await neverStarted(await delivered(line(hook)), end, code);
    const planned: Asking = { ...asking(one), mcp: (gateway) => gateway.workflowRunContinuePlan(one.id, "build") };
    for (const [door, wanted] of [["REST", asking(one)], ["MCP", asking(one)], ["MCP", planned]] as const) {
      const refused = await viaKey(one, OTHER_KEY, false, door, wanted);
      expect(refused).toMatchObject({ code: "APPROVAL_NEEDS_PERSON", details: { approval: "start" } });
      expect(refused.audited).toHaveLength(1);
      expect(refused.audited[0]).toMatchObject(door === "REST"
        ? { action: "workflow.run.continue", target: { id: one.id, metadata: { refused: "APPROVAL_NEEDS_PERSON" } } }
        : { tool: "workflow_run_continue", target: { id: one.id }, metadata: { refused: "APPROVAL_NEEDS_PERSON" } });
    }
    expect(await runsOf(one)).toHaveLength(1);
    expect(ran(one.e)).toEqual([]);
  });

  it.each(ENDS)("its start approval %s: not the manager or the key that started the run, with the approval right, and it is recorded", async (_how, code, end) => {
    const one = await neverStarted(await started(line(everyStart)), end, code);
    const refused = await carryOn(one, boss);
    expect(refused).toMatchObject({ code: "CONTINUE_NEEDS_APPROVER", statusCode: 403, details: { nodeId: "build", approval: "start", reason: "WORKFLOW_FORBIDDEN" } });
    expect(refused?.message).toStartWith("Nobody approved the start of this run, and continuing it would start it");
    const planned: Asking = { ...asking(one), mcp: (gateway) => gateway.workflowRunContinuePlan(one.id, "build") };
    for (const [door, wanted] of [["REST", asking(one)], ["MCP", asking(one)], ["MCP", planned]] as const) {
      const byStarter = await viaKey(one, STARTER, true, door, wanted);
      expect(byStarter).toMatchObject({ code: "CONTINUE_NEEDS_APPROVER", details: { nodeId: "build", approval: "start", reason: "APPROVAL_STARTED_BY_THIS_KEY" } });
      expect(byStarter.audited).toHaveLength(1);
      expect(JSON.stringify(byStarter.audited[0])).toContain('"refused":"CONTINUE_NEEDS_APPROVER"');
    }
    expect(await runsOf(one)).toHaveLength(1);
  });

  it.each(ENDS)("its start approval %s: whoever may answer continues it, and the new run asks nobody again", async (_how, code, end) => {
    const WHO: Array<(one: Started) => Promise<string | null>> = [
      ...mayAnswer.map((by) => async (one: Started) => (await carryOn(one, by))?.code ?? null),
      async (one) => (await viaKey(one, OTHER_KEY, true, "REST", asking(one))).code,
      async (one) => (await viaKey(one, OTHER_KEY, true, "MCP", asking(one))).code,
    ];
    for (const who of WHO) {
      const one = await neverStarted(await delivered(line(hook)), end, code);
      expect(await who(one)).toBeNull();
      const [, next] = await runsOf(one);
      expect(next).toMatchObject({ trigger: "continue", status: "succeeded" });
      expect(ran(one.e)).toEqual(["build", "pack"]);
    }
  });

  it.each(ENDS)("its start approval %s: it is not opened again by trying its first step again or skipping it, whoever asks", async (_how, code, end) => {
    const one = await neverStarted(await delivered(line(hook)), end, code);
    const { revision } = await one.e.run(one.id);
    const id = await stepId(one, "start");
    expect((await refusal(one, one.e.service.retryStep(ORG, one.id, id, person("owner"), revision)))?.code).toBe("STEP_NOT_RETRYABLE");
    expect((await refusal(one, one.e.service.skipStep(ORG, one.id, id, person("owner"), revision)))?.code).toBe("STEP_NOT_RETRYABLE");
    expect(ran(one.e)).toEqual([]);
  });

  it("a run whose start was approved and that failed later is continued as any other, also by a key without the right", async () => {
    for (const door of ["REST", "MCP"] as const) {
      const one = await delivered(line(hook), { pack: 1 });
      await sayToStart(one, "approve");
      expect((await one.e.run(one.id)).status).toBe("failed");
      expect((await viaKey(one, OTHER_KEY, false, door, asking(one, "pack"))).code).toBeNull();
      expect(ran(one.e)).toEqual(["build", "pack", "pack"]);
    }
    const own = await started(line(everyStart), { pack: 1 });
    await sayToStart(own, "approve");
    expect(await carryOn(own, boss, "pack")).toBeNull();
    // A workflow that asks before every start asks before this one too.
    expect((await runsOf(own)).map((run) => run.status)).toEqual(["failed", "pending"]);
  });

  it("a run of a workflow that asks nobody before a start is continued as any other", async () => {
    const open = await delivered(line({ ...hook, requireStartApproval: false }), { pack: 1 });
    expect((await viaKey(open, OTHER_KEY, false, "REST", asking(open, "pack"))).code).toBeNull();
    expect(ran(open.e)).toEqual(["build", "pack", "pack"]);
    const byHand = await started(line(), { pack: 1 });
    expect(await carryOn(byHand, boss, "pack")).toBeNull();
    expect(await carryOn(byHand, key, "pack")).toBeNull();
    expect((await viaKey(byHand, STARTER, false, "MCP", asking(byHand, "pack"))).code).toBeNull();
    // Cancelled before its first step, with nobody asked: there was no yes to wait for.
    const stopped = await started(flow([slow("wait"), exec("pack")], [["start", "wait"], ["wait", "pack"]]));
    expect(await refusal(stopped, stopped.e.service.cancelRun(ORG, stopped.id, boss))).toBeNull();
    expect(await carryOn(stopped, boss, "wait")).toBeNull();
  });
});
