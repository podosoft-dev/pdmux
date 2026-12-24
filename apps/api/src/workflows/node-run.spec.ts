import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";

import { AppException } from "../common/app-exception";
import { engineFlow, engineHarness, HOST, ORG, OWNER, type EngineHarness } from "./engine.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { closeHarnesses, dropSchema, issueHarness, queueFlow } from "./issue-flow.fixture";
import { recordNodeRun, type NodeRunInput } from "./node-run";
import type { WorkflowRun } from "./workflow.entity";
import type { RunView, WorkflowActor } from "./workflows.service";

/** One judge node run by itself, with values put in for the steps before it. */

setDefaultTimeout(20_000);
type Json = Record<string, unknown>;

const PERSON: WorkflowActor = { ...OWNER, person: true };
const STRANGER: WorkflowActor = { id: "member", name: "Member", canManage: false, person: true };
const ADMIN: WorkflowActor = { id: "admin", name: "Admin", canManage: true, person: true };
const READER = { hostPaths: true, readKey: false };
const choices = [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }];
const CLI = "claude";

const open: EngineHarness[] = [];
async function harness(options: Parameters<typeof engineHarness>[0] = {}): Promise<EngineHarness> {
  const made = await engineHarness(options);
  open.push(made);
  return made;
}
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
  await closeHarnesses();
});
afterAll(dropSchema);

const says = (choice = "ready", reason = "Two files, both tested"): { stdout: string } => ({ stdout: JSON.stringify({ ...realJudgeResult, structured_output: { choice, reason }, result: JSON.stringify({ choice, reason }) }) });
const judge = (config: Json = {}, more: Json = {}): Json => ({ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is {{ nodes.read.output.stdout }} ready?", choices, ...config }, ...more });
const command = (id: string): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, args: [] } });
/** A step before the judge, the judge, and a step after each of its answers and its failure. */
const flow = (config: Json = {}, extra: Json = {}): Json => engineFlow(
  [command("read"), judge(config), command("go"), command("stop"), command("broken")],
  [["start", "read"], ["read", "judge"], ["judge", "go", "ready"], ["judge", "stop", "hold"], ["judge", "broken", "failure"]], extra,
);
const given = (stdout: string): NodeRunInput["given"] => [{ nodeId: "read", output: { stdout } }];
const refusalOf = (wanted: Promise<unknown>): Promise<unknown> => wanted.then(() => null, (error: unknown) => {
  if (!(error instanceof AppException)) throw error;
  return { code: error.code, status: error.statusCode, message: error.message, details: error.details };
});
const runNode = (h: EngineHarness, workflowId: string, input: Partial<NodeRunInput> = {}, actor: WorkflowActor = PERSON, organizationId = ORG): Promise<RunView> =>
  h.service.runNode(organizationId, workflowId, actor, { nodeId: "judge", ...input }, READER).then(({ run }) => run);
/** Saves `raw` without running it. */
const saved = async (h: EngineHarness, raw: Json = flow(), actor: WorkflowActor = OWNER): Promise<string> => (await h.service.create(ORG, actor, raw)).id;
const commands = (h: EngineHarness): string[] => h.execs.map((one) => one.command);
const prompt = (h: EngineHarness, index = 0): string => h.execs[index]?.stdin ?? "";

describe("[TC-PDFLOW-853] the node's command is the only thing that leaves", () => {
  it("[TC-PDFLOW-853] runs the judge and nothing before or after it, whatever it answers", async () => {
    const h = await harness();
    const id = await saved(h);
    const run = await runNode(h, id, { given: given("the plan") });
    expect(run).toMatchObject({ onlyNodeId: "judge", trigger: "manual", dryRun: true, status: "queued" });
    await h.drain();
    expect(commands(h)).toEqual([CLI]);
    await h.answerExec(0, says("ready"));
    expect(commands(h)).toEqual([CLI]);
    const ended = await h.service.getRun(ORG, run.id, PERSON);
    expect(ended).toMatchObject({ status: "succeeded", onlyNodeId: "judge", judgeCostUsd: 0.005847 });
    expect(ended.steps.map((step) => [step.nodeId, step.status, step.carriedFromRunId]).sort()).toEqual([["judge", "succeeded", null], ["read", "succeeded", run.id]]);
    expect(ended.steps.find((step) => step.nodeId === "judge")).toMatchObject({ branch: "ready", output: { choice: "ready", reason: "Two files, both tested" } });
    // An answer it cannot read fails the run, and the failure edge is not followed.
    const second = await runNode(h, id, { given: given("the plan") });
    await h.drain();
    await h.answerExec(1, { stdout: "no json" });
    expect(await h.run(second.id)).toMatchObject({ status: "failed", code: "JUDGE_NO_ANSWER" });
    expect(commands(h)).toEqual([CLI, CLI]);
  });

  it("[TC-PDFLOW-853] tells nobody: not of the failed step, not of the run's end", async () => {
    const h = await harness();
    const told: string[] = [];
    h.engine.setPorts({ events: new Proxy({}, { get: (_target, name) => () => { told.push(String(name)); } }) as never });
    const id = await saved(h);
    await runNode(h, id, { given: given("x") });
    await h.drain();
    await h.answerExec(0, { stdout: "no json" });
    expect(told).toEqual([]);
    // The same events do go out for a run of the workflow.
    await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await h.answerExec(1, { exitCode: 1 });
    expect(told).toContain("stepFailed");
  });

  it("[TC-PDFLOW-853] runs a judge inside a repeat group once, and leaves the group alone", async () => {
    const h = await harness();
    const id = await saved(h, engineFlow(
      [command("read"), { id: "loop", type: "repeat", config: { max: 3 } }, judge({}, { group: "loop" }), { id: "check", type: "condition", group: "loop", config: { left: "{{ nodes.judge.output.choice }}", op: "eq", right: "ready" } }, command("after")],
      [["start", "read"], ["read", "loop"], ["judge", "check", "ready"], ["loop", "after", "done"]],
    ));
    const run = await runNode(h, id, { given: given("the plan") });
    await h.drain();
    await h.answerExec(0, says("hold"));
    expect(commands(h)).toEqual([CLI]);
    expect([...(await h.steps(run.id)).keys()].sort()).toEqual(["judge", "read"]);
    expect((await h.run(run.id)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-854] a draft runs without being saved", () => {
  it("[TC-PDFLOW-854] asks what the draft says, and the workflow keeps the version it had", async () => {
    const h = await harness();
    const id = await saved(h);
    const run = await runNode(h, id, { definition: flow({ prompt: "DRAFTED: {{ nodes.read.output.stdout }}" }), given: given("the plan") });
    await h.drain();
    expect(prompt(h)).toContain("DRAFTED: the plan");
    await h.answerExec(0, says());
    const workflow = await h.service.get(ORG, id);
    expect(workflow.currentVersion).toBe(1);
    expect(JSON.stringify(workflow.definition)).not.toContain("DRAFTED");
    expect(await h.service.versions(ORG, id)).toHaveLength(1);
    // Without one the saved version is what runs, and the run says which.
    expect((await h.run(run.id)).version).toBe(1);
    await runNode(h, id, { given: given("the plan") });
    await h.drain();
    expect(prompt(h, 1)).toContain("Is the plan ready?");
  });

  it("[TC-PDFLOW-855] holds a draft to what a save holds it to, and records nothing when it is refused", async () => {
    const h = await harness();
    const owned = await saved(h, flow(), STRANGER);
    const tries: Array<[Json, WorkflowActor]> = [[flow({ choices: [] }), STRANGER], [flow({}, { allowBypass: true }), STRANGER]];
    const codes: unknown[] = [];
    for (const [definition, actor] of tries) codes.push(((await refusalOf(runNode(h, owned, { definition, given: given("x") }, actor))) as { code: string }).code);
    expect(codes).toEqual(["WORKFLOW_INVALID", "FLEET_ADMIN_REQUIRED"]);
    expect(await h.service.listRuns(ORG, { workflowId: owned })).toEqual([]);
    await h.drain();
    expect(h.execs).toEqual([]);
  });
});

describe("[TC-PDFLOW-856] the values come from a past run or from the person", () => {
  const reading = (config: Json = {}): Json => flow(
    { prompt: "{{ nodes.read.output.stdout }} | {{ inputs.target }} | {{ trigger.body.ref }} | {{ subject.key }}", ...config },
    { inputs: [{ key: "target", label: "Target", type: "string", default: "web" }, { key: "depth", label: "Depth", type: "number", default: 1 }] },
  );

  /** A run of the workflow whose first step answered `stdout`, about an issue, ended at the judge. */
  async function past(h: EngineHarness, id: string, stdout: string): Promise<string> {
    const { id: runId } = await h.service.runManual(ORG, id, OWNER, { target: "api" }, { subject: { key: "acme/app#7", url: null } });
    await h.drain();
    await h.answerExec(h.execs.length - 1, { stdout });
    await h.answerExec(h.execs.length - 1, says("hold"));
    await h.answerExec(h.execs.length - 1, {});
    return runId;
  }

  it("[TC-PDFLOW-856] fills the prompt from the run that was chosen: its outputs, its inputs and its issue", async () => {
    const h = await harness();
    const id = await saved(h, reading());
    const from = await past(h, id, "the old plan");
    const run = await runNode(h, id, { fromRunId: from, trigger: { body: { ref: "main" } } });
    await h.drain();
    expect(prompt(h, h.execs.length - 1)).toContain("the old plan | api | main | acme/app#7");
    // Only what the node reads is put in, and the run page says which run it came from.
    const steps = await h.steps(run.id);
    expect([...steps.keys()].sort()).toEqual(["judge", "read"]);
    expect(steps.get("read")?.carriedFromRunId).toBe(from);
  });

  it("[TC-PDFLOW-857] what the person gives wins over the run's, and the rest stays the run's", async () => {
    const h = await harness();
    const id = await saved(h, reading());
    const from = await past(h, id, "the old plan");
    await runNode(h, id, { fromRunId: from, given: given("my own plan"), inputs: { target: "docs" }, trigger: { body: { ref: "main" } }, subject: { key: "acme/app#8", url: null } });
    await h.drain();
    expect(prompt(h, h.execs.length - 1)).toContain("my own plan | docs | main | acme/app#8");
    expect(prompt(h, h.execs.length - 1)).not.toContain("the old plan");
  });

  it("[TC-PDFLOW-858] a value that holds a template is sent as it is", async () => {
    const h = await harness();
    const id = await saved(h, reading());
    await runNode(h, id, { given: given("Say {{ inputs.target }} and {{ nodes.nobody.output.x }}"), inputs: { target: "{{ subject.key }}" }, trigger: { body: { ref: "main" } }, subject: { key: "acme/app#8", url: null } });
    await h.drain();
    expect(prompt(h)).toContain("Say {{ inputs.target }} and {{ nodes.nobody.output.x }} | {{ subject.key }} | main | acme/app#8");
  });

  it("[TC-PDFLOW-859] sends nothing while a value is missing, and names every one of them", async () => {
    const h = await harness();
    const id = await saved(h, reading());
    expect(await refusalOf(runNode(h, id, {}))).toMatchObject({
      code: "NODE_RUN_VALUES_MISSING", status: 400, details: { expressions: ["{{ nodes.read.output.stdout }}", "{{ trigger.body.ref }}", "{{ subject.key }}"] },
    });
    // A value given but not the one that is read is still a hole.
    expect(await refusalOf(runNode(h, id, { given: [{ nodeId: "read", output: { stderr: "x" } }], trigger: { body: { ref: "main" } }, subject: { key: "a#1", url: null } }))).toMatchObject({ details: { expressions: ["{{ nodes.read.output.stdout }}"] } });
    await h.drain();
    expect([h.execs, await h.service.listRuns(ORG, { workflowId: id })]).toEqual([[], []]);
  });

  it("[TC-PDFLOW-856] refuses a value it could not use: an unknown step or input, the node's own, one of the wrong kind", async () => {
    const h = await harness();
    const id = await saved(h, reading());
    const code = async (input: Partial<NodeRunInput>): Promise<unknown> => ((await refusalOf(runNode(h, id, input))) as { code: string } | null)?.code;
    expect(await code({ given: [{ nodeId: "nobody", output: {} }] })).toBe("VALIDATION_ERROR");
    expect(await code({ given: [{ nodeId: "judge", output: {} }] })).toBe("VALIDATION_ERROR");
    expect(await code({ given: [{ nodeId: "read", branch: "success" }] })).toBe("VALIDATION_ERROR");
    expect(await code({ given: given("x"), inputs: { nobody: "x" } })).toBe("WORKFLOW_INVALID");
    expect(await code({ given: given("x"), inputs: { depth: "deep" } })).toBe("WORKFLOW_INVALID");
  });

  it("[TC-PDFLOW-856] takes a pick's output without its hold, so the run that has the session keeps it", async () => {
    const h = await harness();
    const id = await saved(h, engineFlow(
      [{ id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } }, judge({ prompt: "{{ nodes.pick.output.sessionName }}" }), { id: "ask", type: "approval", config: { title: "Go on?", options: [{ id: "go", label: "Go" }] } }],
      [["start", "pick"], ["pick", "ask"], ["ask", "judge", "go"]],
    ));
    const { id: holding } = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    const lease = (await h.steps(holding)).get("pick")?.output?.leaseId;
    expect(typeof lease).toBe("string");
    const run = await runNode(h, id, { fromRunId: holding });
    await h.drain();
    await h.answerExec(0, says());
    expect((await h.run(run.id)).status).toBe("succeeded");
    expect((await h.steps(run.id)).get("pick")?.output).not.toHaveProperty("leaseId");
    // Released once would be released for the run that still waits on its approval.
    const released: string[] = [];
    const typed = await runNode(h, id, { given: [{ nodeId: "pick", output: { sessionName: "w1", leaseId: String(lease), hostId: HOST, sessionKey: "$1" } }] });
    const dispatch = (h.engine as unknown as { deps: { dispatch: { releaseLease(organizationId: string, leaseId: string): Promise<unknown> } } }).deps.dispatch;
    const release = dispatch.releaseLease;
    dispatch.releaseLease = async (organizationId, leaseId) => { released.push(leaseId); return release(organizationId, leaseId); };
    await h.drain();
    await h.service.cancelRun(ORG, typed.id, PERSON);
    expect(released).toEqual([]);
  });
});

describe("[TC-PDFLOW-860] only an AI decision can be run by itself", () => {
  it("[TC-PDFLOW-860] refuses a judge that runs a command of its own", async () => {
    const h = await harness();
    const id = await saved(h);
    for (const config of [{ command: "/opt/other" }, { command: "claude" }]) {
      expect(await refusalOf(runNode(h, id, { definition: flow(config), given: given("x") }))).toMatchObject({ code: "VALIDATION_ERROR", status: 400 });
    }
    await h.drain();
    expect(h.execs).toEqual([]);
  });

  it("[TC-PDFLOW-861] refuses a command on a host", async () => {
    const h = await harness();
    const id = await saved(h);
    expect(await refusalOf(runNode(h, id, { nodeId: "read" }))).toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("host.exec") });
    expect(await refusalOf(runNode(h, id, { nodeId: "nobody" }))).toMatchObject({ code: "NODE_NOT_FOUND", status: 404 });
    await h.drain();
    expect(h.execs).toEqual([]);
  });

  it("[TC-PDFLOW-862] refuses every other kind: conditions, sessions, issues, notices, approvals, requests", async () => {
    const h = await harness();
    const others: Json[] = [
      { id: "one", type: "condition", config: { left: "a", op: "exists" } },
      { id: "two", type: "session.pick", config: { want: "shell" } },
      { id: "three", type: "issue.update", config: { connection: "github", issue: "acme/app#1", comment: "x" } },
      { id: "four", type: "notify", config: { title: "x" } },
      { id: "five", type: "approval", config: { title: "x", options: [{ id: "go", label: "Go" }] } },
      { id: "six", type: "http.request", config: { connection: "web", method: "GET", path: "/" } },
      { id: "seven", type: "delay", config: { ms: 1000 } },
    ];
    const id = await saved(h, engineFlow(others, others.map((node) => ["start", String(node.id)])));
    for (const node of others) expect(await refusalOf(runNode(h, id, { nodeId: String(node.id) })), String(node.type)).toMatchObject({ code: "VALIDATION_ERROR", status: 400 });
    expect(await h.service.listRuns(ORG, { workflowId: id })).toEqual([]);
  });
});

describe("[TC-PDFLOW-863] who may run a node", () => {
  it("[TC-PDFLOW-863] the workflow's owner and an administrator, and nobody else", async () => {
    const h = await harness();
    const id = await saved(h, flow(), STRANGER);
    expect(await refusalOf(runNode(h, id, { given: given("x") }, { ...STRANGER, id: "another" }))).toMatchObject({ code: "WORKFLOW_FORBIDDEN", status: 403 });
    for (const actor of [STRANGER, ADMIN]) {
      const run = await runNode(h, id, { given: given("x") }, actor);
      await h.drain();
      await h.answerExec(h.execs.length - 1, says());
      expect(await h.run(run.id)).toMatchObject({ status: "succeeded", ownerId: "member", startedById: actor.id });
    }
  });

  it("[TC-PDFLOW-864] no key of any tier, also one signed in as its person, and no retry by one", async () => {
    const h = await harness();
    const id = await saved(h);
    const key = { id: "k1", name: "laptop", over: "api" as const };
    for (const actor of [{ ...PERSON, person: false, viaKey: key }, { ...ADMIN, viaKey: key }, { ...OWNER }] as WorkflowActor[]) {
      expect(await refusalOf(runNode(h, id, { given: given("x") }, actor))).toMatchObject({ code: "NODE_RUN_NEEDS_PERSON", status: 403 });
    }
    const run = await runNode(h, id, { given: given("x") });
    await h.drain();
    await h.answerExec(0, { stdout: "no json" });
    const step = (await h.steps(run.id)).get("judge");
    const { revision } = await h.run(run.id);
    expect(await refusalOf(h.service.retryStep(ORG, run.id, String(step?.id), { ...PERSON, viaKey: key }, revision))).toMatchObject({ code: "NODE_RUN_NEEDS_PERSON" });
    await h.drain();
    expect(h.execs).toHaveLength(1);
  });

  it("[TC-PDFLOW-874] a person signed in may while the workflow is off", async () => {
    const h = await harness();
    const id = await saved(h);
    await h.service.setEnabled(ORG, id, OWNER, false);
    h.clock.now += 1_000;
    const run = await runNode(h, id, { given: given("x") });
    await h.drain();
    await h.answerExec(0, says());
    expect((await h.run(run.id)).status).toBe("succeeded");
    expect((await h.service.get(ORG, id)).enabled).toBe(false);
  });

  it("[TC-PDFLOW-875] another organization's workflow and run are not found, nor a run of another workflow", async () => {
    const h = await harness();
    const id = await saved(h);
    const other = await saved(h);
    expect(await refusalOf(runNode(h, id, { given: given("x") }, PERSON, "personal:another"))).toMatchObject({ code: "WORKFLOW_NOT_FOUND", status: 404 });
    const run = await runNode(h, other, { given: given("the other's secret") });
    expect(await refusalOf(runNode(h, id, { fromRunId: run.id }))).toMatchObject({ code: "RUN_NOT_FOUND", status: 404 });
    expect(await refusalOf(runNode(h, id, { fromRunId: randomUUID() }))).toMatchObject({ code: "RUN_NOT_FOUND", status: 404 });
  });
});

describe("[TC-PDFLOW-865] the host it asks on", () => {
  const ELSEWHERE = "22222222-2222-4222-8222-222222222222";
  const session = (extra: Json = {}): Json => engineFlow([{ id: "pick", type: "session.pick", config: { want: "shell" } }, judge({ hostId: undefined, session: "pick", prompt: "Ready?" })], [["start", "pick"], ["pick", "judge"]], extra);

  it("[TC-PDFLOW-865] a host outside the workflow's, by id or by tag, is refused and nothing is sent", async () => {
    const h = await harness({ tags: ["office"] });
    const byId = await saved(h, session({ hostScope: { hostIds: [ELSEWHERE] } }));
    const byTag = await saved(h, session({ hostScope: { tags: ["build"] } }));
    for (const id of [byId, byTag]) expect(await refusalOf(runNode(h, id, { hostId: HOST }))).toMatchObject({ code: "HOST_OUT_OF_SCOPE" });
    const inside = await saved(h, session({ hostScope: { tags: ["office"] } }));
    await runNode(h, inside, { hostId: HOST });
    await h.drain();
    expect(commands(h)).toEqual([CLI]);
  });

  it("[TC-PDFLOW-866] a judge that works on a session's host needs one chosen, and holds no session", async () => {
    const h = await harness();
    const id = await saved(h, session());
    expect(await refusalOf(runNode(h, id))).toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("hostId") });
    const run = await runNode(h, id, { hostId: HOST });
    await h.drain();
    await h.answerExec(0, says());
    expect([...(await h.steps(run.id)).keys()]).toEqual(["judge"]);
    expect((await h.run(run.id)).status).toBe("succeeded");
    // One that names its own host asks there, whatever the caller says.
    const own = await saved(h);
    expect(await refusalOf(runNode(h, own, { hostId: ELSEWHERE, given: given("x") }))).toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("[TC-PDFLOW-867] one at a time, and beside everything else", () => {
  it("[TC-PDFLOW-867] the second of two at once is refused, and the first's end makes room", async () => {
    const h = await harness();
    const id = await saved(h);
    const tried = await Promise.all([1, 2, 3].map(() => refusalOf(runNode(h, id, { given: given("x") }))));
    expect(tried.filter((one) => one === null)).toHaveLength(1);
    const [made] = await h.service.listRuns(ORG, { workflowId: id });
    for (const one of tried.filter((each) => each !== null)) expect(one).toMatchObject({ code: "NODE_RUN_BUSY", status: 409, details: { runId: made?.id } });
    expect(await h.service.listRuns(ORG, { workflowId: id })).toHaveLength(1);
    await h.drain();
    expect(await refusalOf(runNode(h, id, { given: given("x") }))).toMatchObject({ code: "NODE_RUN_BUSY" });
    // Another workflow's is not in the way.
    await runNode(h, await saved(h), { given: given("x") });
    await h.answerExec(0, { stdout: "no json" });
    const next = await runNode(h, id, { given: given("y") });
    // Nor does the retry of the ended one open a second beside it.
    const step = (await h.steps(String(made?.id))).get("judge");
    expect(await refusalOf(h.service.retryStep(ORG, String(made?.id), String(step?.id), PERSON, (await h.run(String(made?.id))).revision))).toMatchObject({ code: "NODE_RUN_BUSY", details: { runId: next.id } });
    expect((await h.run(String(made?.id))).status).toBe("failed");
  });

  it("[TC-PDFLOW-868] a schedule of a workflow that runs one at a time starts on time beside it, waiting or under way", async () => {
    const h = await harness();
    const scheduled = flow({}, { concurrency: { maxRuns: 1 } });
    (scheduled.nodes as Json[])[0] = { id: "start", type: "trigger.schedule", config: { cron: "* * * * *" }, position: { x: 0, y: 0 } };
    const id = await saved(h, scheduled);
    await runNode(h, id, { given: given("x") });
    // Not started yet: it is in line, and a tick skips a workflow with a run in line.
    await h.engine.start({ workflowId: id, scheduled: true });
    await h.drain();
    expect(commands(h).sort()).toEqual([CLI, "read"]);
    const runs = await h.service.listRuns(ORG, { workflowId: id });
    expect(runs.map((run) => [run.trigger, run.status]).sort()).toEqual([["manual", "running"], ["schedule", "running"]]);
    // And the other way round: the schedule's run has the one place, and a person can still try the prompt.
    await h.service.cancelRun(ORG, String(runs.find((run) => run.onlyNodeId)?.id), PERSON);
    await runNode(h, id, { given: given("x") });
    await h.drain();
    expect(commands(h).filter((name) => name === CLI)).toHaveLength(2);
  });

  it("[TC-PDFLOW-869] it is not one of its owner's five, and is not held back by them", async () => {
    const h = await harness();
    for (let n = 0; n < 5; n++) await runNode(h, await saved(h), { given: given("x") });
    await h.drain();
    const id = await saved(h);
    for (let n = 0; n < 5; n++) await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    expect((await h.service.listRuns(ORG, { workflowId: id })).map((run) => run.status)).toEqual(Array.from({ length: 5 }, () => "running"));
    const sixth = await runNode(h, id, { given: given("x") });
    await h.drain();
    expect((await h.run(sixth.id)).status).toBe("running");
  });
});

describe("[TC-PDFLOW-871] it is no try and no outcome", () => {
  it("[TC-PDFLOW-871] is in no count of the workflow and is not its last run", async () => {
    const h = await harness();
    const id = await saved(h);
    const before = await h.service.get(ORG, id);
    await runNode(h, id, { given: given("x"), subject: { key: "acme/app#1", url: null } });
    await h.drain();
    await h.answerExec(0, { stdout: "no json" });
    const after = await h.service.get(ORG, id);
    expect([after.lastRun, after.outcomes, after.lastCheckedAt]).toEqual([null, before.outcomes, null]);
    expect(await h.service.listRuns(ORG, { subject: "acme/app#1" })).toEqual([]);
    expect(await h.service.listRuns(ORG, { workflowId: id })).toHaveLength(1);
  });

  it("[TC-PDFLOW-871] uses up no try at the issue it is about, also while it is open", async () => {
    const h = await issueHarness();
    const { id } = await h.service.create(ORG, OWNER, queueFlow({ skip: { held: "workflow", maxAttempts: 1, cooldownMinutes: 60 } }));
    h.github.add(1, h.clock.now - 86_400_000);
    const workflow = await h.service.get(ORG, id);
    const [version] = await h.db.query('SELECT "id" FROM "workflow_versions"') as Array<{ id: string }>;
    // As the engine records one (`WorkflowEngine.createNodeRun`), once ended and once still open.
    for (const status of ["failed", "running"] as const) {
      await recordNodeRun({ workflows: h.db.getRepository("workflows"), versions: h.db.getRepository("workflow_versions"), runs: h.db.getRepository("workflow_runs"), steps: h.db.getRepository("workflow_steps") } as never, {
        id: randomUUID(), organizationId: ORG, workflowId: id, versionId: String(version?.id), version: workflow.currentVersion, ownerId: "owner", ownerName: "Owner", trigger: "manual", status, revision: 1,
        inputs: {}, onlyNodeId: "judge", dryRun: true, subjectKey: "acme/app#1", createdAt: new Date(h.clock.now - 60_000), startedAt: new Date(h.clock.now - 60_000),
        ...(status === "failed" ? { finishedAt: new Date(h.clock.now - 30_000) } : {}),
      } as Partial<WorkflowRun> & { id: string; organizationId: string; workflowId: string; onlyNodeId: string }, [], new Date(h.clock.now));
    }
    expect(await h.output(await h.start(id))).toMatchObject({ found: true, key: "acme/app#1" });
  });
});

describe("[TC-PDFLOW-872] what follows its end", () => {
  it("[TC-PDFLOW-872] no clean-up runs when it fails or is cancelled", async () => {
    const h = await harness();
    const raw = flow();
    (raw.nodes as Json[]).push({ id: "clean", type: "cleanup.start", config: {}, position: { x: 0, y: 0 } }, { ...command("reset"), position: { x: 0, y: 0 } });
    (raw.edges as Json[]).push({ id: "c1", from: "clean", to: "reset", when: "success" });
    const id = await saved(h, raw);
    const failed = await runNode(h, id, { given: given("x") });
    await h.drain();
    await h.answerExec(0, { stdout: "no json" });
    const cancelled = await runNode(h, id, { given: given("x") });
    await h.drain();
    await h.service.cancelRun(ORG, cancelled.id, PERSON);
    await h.drain();
    expect([(await h.run(failed.id)).cleanupStatus, (await h.run(cancelled.id)).cleanupStatus]).toEqual(["none", "none"]);
    expect(commands(h)).toEqual([CLI, CLI]);
  });

  it("[TC-PDFLOW-873] it cannot be continued, changed or passed over, and the node can be run again", async () => {
    const h = await harness();
    const id = await saved(h);
    const run = await runNode(h, id, { given: given("the plan") });
    await h.drain();
    expect(await refusalOf(h.service.editRun(ORG, run.id, PERSON, { action: "delete", nodeId: "go", revision: (await h.run(run.id)).revision }))).toMatchObject({ code: "STEP_STARTED", status: 409 });
    await h.answerExec(0, { stdout: "no json" });
    for (const nodeId of ["judge", "go"]) {
      expect(await refusalOf(h.service.continueRun(ORG, run.id, PERSON, { nodeId, confirm: true }))).toMatchObject({ code: "CONTINUE_NOT_ALLOWED", status: 409 });
      expect(await refusalOf(h.service.continuePreview(ORG, run.id, PERSON, nodeId))).toMatchObject({ code: "CONTINUE_NOT_ALLOWED" });
    }
    const step = String((await h.steps(run.id)).get("judge")?.id);
    expect(await refusalOf(h.service.skipStep(ORG, run.id, step, PERSON, (await h.run(run.id)).revision))).toMatchObject({ code: "STEP_NOT_RETRYABLE" });
    await h.service.retryStep(ORG, run.id, step, PERSON, (await h.run(run.id)).revision);
    await h.drain();
    expect(prompt(h, 1)).toBe(prompt(h, 0));
    await h.answerExec(1, says());
    expect(await h.run(run.id)).toMatchObject({ status: "succeeded", onlyNodeId: "judge", dryRun: true });
    expect(commands(h)).toEqual([CLI, CLI]);
  });

  it("[TC-PDFLOW-876] a server that stopped finishes that node and starts no other", async () => {
    const h = await harness();
    const id = await saved(h);
    const run = await runNode(h, id, { given: given("the plan") });
    // Stopped before it started, then again with the step made and not looked at.
    for (let stop = 0; stop < 2; stop++) {
      h.loseQueue();
      h.clock.now += 10 * 60_000;
      await h.engine.sweep();
      if (stop === 0) {
        const { engine } = h;
        const step = engine.step.bind(engine);
        engine.step = async () => undefined;
        await h.drain();
        engine.step = step;
      }
    }
    await h.drain();
    expect(commands(h)).toEqual([CLI]);
    await h.answerExec(0, says());
    // And once more with the answer in and the run not told.
    expect((await h.run(run.id)).status).toBe("succeeded");
    expect([...(await h.steps(run.id)).keys()].sort()).toEqual(["judge", "read"]);
    expect(commands(h)).toEqual([CLI]);
  });
});
