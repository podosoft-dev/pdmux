import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { execOutputSchema, type ExecOutput } from "@pdmux/protocol";

import type { LivePart } from "../agents/live-output";
import { engineFlow, HOST, type EngineHarness } from "./engine.fixture";
import { commandIdOf, OTHER_HOST, restartHarnesses } from "./exec-restart.fixture";
import { liveStepView, type LiveStepView } from "./live-step";
import { cleanTeamFixtures, OWNER_SCOPE, plainFlow, teamFixture, type TeamFixture } from "./team-workflow.fixture";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** A running command's output, from the engine that says when a step lets go of it to the route that answers with it. */

setDefaultTimeout(20_000);
const harness = restartHarnesses();
afterEach(cleanTeamFixtures);

const COMMAND = { id: "build", type: "host.exec", config: { hostId: HOST, command: "make", args: ["all"] } };
const JUDGE = { id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Good?", choices: [{ id: "yes", description: "Go on" }, { id: "no", description: "Stop" }] } };
const SAID = "S3CRET-TEXT";
const frame = (commandId: string, seq: number, stdout: string, over: Partial<ExecOutput> = {}): ExecOutput => execOutputSchema.parse({ commandId, seq, stdout, ...over });

/** A run whose one step runs a command, its output asked for as `AgentExecService` does. */
async function running(h: EngineHarness, node: Record<string, unknown> = COMMAND) {
  const { runId } = await h.start(engineFlow([node], [["start", String(node.id)]]));
  const commandId = commandIdOf(h, 0);
  const liveFor = h.execs[0]?.liveFor;
  if (liveFor) h.live.begin(commandId, HOST, liveFor, true);
  return { runId, commandId, liveFor, step: (await h.steps(runId)).get(String(node.id))! };
}

describe("[TC-PDAUTO-371] the engine says which step a command is for and when it lets go of it", () => {
  it("[TC-PDAUTO-371] a command step asks to be followed; a judge does not", async () => {
    const h = await harness();
    const { liveFor, step } = await running(h);
    expect(liveFor).toBe(step.id);
    const judged = await harness();
    await judged.start(engineFlow([JUDGE], [["start", "judge"]]));
    expect(judged.execs).toHaveLength(1);
    expect(judged.execs[0]).not.toHaveProperty("liveFor");
  });

  it("[TC-PDAUTO-371] a cancel forgets what was printed although the command runs on", async () => {
    const h = await harness();
    const { runId, commandId } = await running(h);
    await h.live.take(HOST, frame(commandId, 0, SAID));
    expect(h.live.size).toBe(1);
    const run = await h.run(runId);
    await h.service.cancelRun(run.organizationId, runId, { id: "owner", name: "Owner", canManage: true }, run.revision);
    await h.drain();
    expect((await h.steps(runId)).get("build")?.status).toBe("cancelled");
    expect(h.live.size).toBe(0);
    expect(await h.live.take(HOST, frame(commandId, 1, SAID))).toBe(false);
  });

  it("[TC-PDAUTO-371] a step that gave up on its command, the sweep past its deadline, forgets it", async () => {
    const h = await harness();
    const { runId, commandId } = await running(h);
    await h.live.take(HOST, frame(commandId, 0, SAID));
    h.clock.now += 24 * 3_600_000;
    await h.engine.sweep();
    await h.drain();
    // Nobody can say whether it ran: the step waits for a person, and no longer for the command.
    expect((await h.steps(runId)).get("build")?.status).toBe("needs-attention");
    expect(h.live.size).toBe(0);
  });

  it("[TC-PDAUTO-371] after a restart a frame finds the step by its command and host, and only while it waits", async () => {
    const h = await harness();
    const { commandId, step } = await running(h);
    expect(await h.engine.liveStepOf(HOST, commandId)).toBe(step.id);
    expect(await h.engine.liveStepOf(OTHER_HOST, commandId)).toBeNull();
    await h.answerExec(0, { exitCode: 0, stdout: "done" });
    expect(await h.engine.liveStepOf(HOST, commandId)).toBeNull();
    const judged = await harness();
    const { runId } = await judged.start(engineFlow([JUDGE], [["start", "judge"]]));
    // What a judge's CLI prints is never shown, whatever an agent sends.
    expect((await judged.steps(runId)).get("judge")?.dispatchId).toBe(commandIdOf(judged, 0));
    expect(await judged.engine.liveStepOf(HOST, commandIdOf(judged, 0))).toBeNull();
  });

  it("[TC-PDAUTO-371] nothing of it is written: not to a row, not to an audit record, not to the log", async () => {
    const h = await harness();
    const logged: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => { logged.push(String(chunk)); return true; }) as typeof process.stdout.write;
    const told = console as unknown as Record<string, unknown>;
    const held = ["log", "warn", "error", "debug", "info"].map((name) => [name, told[name]] as const);
    for (const [name] of held) told[name] = (...parts: unknown[]) => void logged.push(parts.map(String).join(" "));
    let rows = "";
    try {
      const { runId, commandId } = await running(h);
      await h.live.take(HOST, frame(commandId, 0, SAID, { stderr: SAID }));
      await h.live.take(OTHER_HOST, frame(commandId, 1, SAID));
      await h.engine.sweep();
      await h.drain();
      rows = JSON.stringify([await h.run(runId), [...(await h.steps(runId)).values()]]);
      await h.answerExec(0, { exitCode: 0, stdout: "the result" });
      rows += JSON.stringify([await h.run(runId), [...(await h.steps(runId)).values()]]);
    } finally {
      process.stdout.write = write;
      for (const [name, was] of held) told[name] = was;
    }
    expect(rows).toContain("the result");
    expect(rows).not.toContain(SAID);
    expect(JSON.stringify(h.audits)).not.toContain(SAID);
    expect(logged.join("\n")).not.toContain(SAID);
  });
});

const CONVERSATION = "/home/owner/.claude/projects/app/1f0c.jsonl";
const REPORT = `pdmux-report: {"costUsd": 0.42, "transcriptPath": "${CONVERSATION}"}`;

/** A run of the owner's with one step under way whose command printed two lines, the second a report line. */
async function underWay(f: TeamFixture, over: Partial<WorkflowStep> = {}): Promise<{ workflowId: string; runId: string; stepId: string; commandId: string; path: string }> {
  const workflowId = await f.save(plainFlow());
  f.as("owner");
  const started = await f.start(workflowId);
  const runId = ((await started.json()) as { run: { id: string } }).run.id;
  const [stepId, commandId] = [crypto.randomUUID(), crypto.randomUUID()];
  await f.db.getRepository(WorkflowStep).insert({
    id: stepId, runId, organizationId: OWNER_SCOPE, nodeId: "build", nodeType: "host.exec", status: "waiting", attempt: 0, wakes: 0, branch: null, output: null, code: null, message: null,
    hostId: HOST, wakeKind: "exec", wakeKey: commandId, deadlineAt: null, wakeAt: null, dispatchId: commandId, decision: null, carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: null, ...over,
  } as never);
  await f.db.getRepository(WorkflowRun).update({ id: runId }, { status: "running" });
  f.live.begin(commandId, HOST, stepId, true);
  await f.live.take(HOST, frame(commandId, 0, `compiling\n${REPORT}\n`, { stderr: "careful\n" }));
  return { workflowId, runId, stepId, commandId, path: `/workflows/runs/${runId}/steps/${stepId}/output` };
}

const textOf = (parts: LivePart[] | undefined): string => (parts ?? []).map((part) => part.text).join("");
async function ask(f: TeamFixture, path: string): Promise<{ status: number; code?: string; output: LiveStepView }> {
  const response = await f.request("GET", path);
  const body = (await response.json()) as { output: LiveStepView; error?: { code: string } };
  return { status: response.status, output: body.output, ...(body.error ? { code: body.error.code } : {}) };
}

describe("[TC-PDAUTO-373] who reads a running command's output", () => {
  it("[TC-PDAUTO-373] the run's owner and a write key read all of it", async () => {
    const f = await teamFixture();
    const { path } = await underWay(f);
    for (const extra of [{}, { apiKey: { keyId: "k", name: "k", tier: "write" } }]) {
      f.as("owner", extra);
      const { status, output } = await ask(f, path);
      expect([status, output.state, output.connected]).toEqual([200, "live", true]);
      expect(textOf(output.stdout)).toBe(`compiling\n${REPORT}\n`);
      expect(textOf(output.stderr)).toBe("careful\n");
    }
  });

  it("[TC-PDAUTO-373] a read-tier key, which gets no step's output in the run, is refused", async () => {
    const f = await teamFixture();
    const { path, runId } = await underWay(f);
    f.as("owner", { apiKey: { keyId: "k", name: "k", tier: "read" } });
    const answer = await ask(f, path);
    expect([answer.status, answer.code, answer.output]).toEqual([403, "API_KEY_FORBIDDEN", undefined as unknown as LiveStepView]);
    // The run itself is the key's to read, without any output: the two say the same.
    const run = (await (await f.request("GET", `/workflows/runs/${runId}`)).json()) as { run: { steps: Array<{ output: unknown }> } };
    expect(run.run.steps.map((step) => step.output)).toEqual([null]);
  });

  it("[TC-PDAUTO-373] another organization hears that there is no such run, whatever step it names", async () => {
    const f = await teamFixture();
    const { workflowId, path, runId } = await underWay(f);
    await f.share(workflowId, "view");
    for (const who of ["stranger"]) {
      f.as(who);
      expect(await ask(f, path)).toMatchObject({ status: 404, code: "RUN_NOT_FOUND" });
    }
    f.as("owner");
    expect(await ask(f, `/workflows/runs/${runId}/steps/${crypto.randomUUID()}/output`)).toMatchObject({ status: 404, code: "STEP_NOT_FOUND" });
    expect(await ask(f, `/workflows/runs/${runId}/steps/nothing/output`)).toMatchObject({ status: 404, code: "STEP_NOT_FOUND" });
  });

  it("[TC-PDAUTO-373] a step of another run is not read through a run the caller has", async () => {
    const f = await teamFixture();
    const [one, two] = [await underWay(f), await underWay(f)];
    f.as("owner");
    expect(await ask(f, `/workflows/runs/${one.runId}/steps/${two.stepId}/output`)).toMatchObject({ status: 404, code: "STEP_NOT_FOUND" });
  });

  it("[TC-PDAUTO-373] a member through a team share reads it without where the conversation is kept, as in the run", async () => {
    const f = await teamFixture();
    const { workflowId, path } = await underWay(f);
    await f.share(workflowId, "view");
    f.as("member");
    const { status, output } = await ask(f, path);
    expect(status).toBe(200);
    expect(textOf(output.stdout)).toBe('compiling\npdmux-report: {"costUsd": 0.42} [the rest is withheld]\n');
    expect(JSON.stringify(output)).not.toContain("/home/owner");
  });

  it("[TC-PDAUTO-373] a member of the organization who does not administer it reads it so too; its administrator all of it", async () => {
    const f = await teamFixture();
    const { path, runId, stepId } = await underWay(f);
    await f.db.getRepository(WorkflowRun).update({ id: runId }, { organizationId: "org-1" });
    await f.db.getRepository(WorkflowStep).update({ id: stepId }, { organizationId: "org-1" });
    const shown = async (role: string): Promise<string> => {
      f.as("member", { user: { id: "member", name: "Member", email: "member@example.com", role }, session: { activeOrganizationId: "org-1" } });
      return textOf((await ask(f, path)).output.stdout);
    };
    expect(await shown("user")).toBe('compiling\npdmux-report: {"costUsd": 0.42} [the rest is withheld]\n');
    expect(await shown("admin")).toBe(`compiling\n${REPORT}\n`);
  });

  it("[TC-PDAUTO-373] a report line cut by a gap keeps its place to itself, also while its end is not there yet", async () => {
    const f = await teamFixture();
    const { workflowId, path, commandId } = await underWay(f);
    await f.share(workflowId, "view");
    f.as("member");
    // seq 1 and 2 were lost, and with them the line's beginning.
    await f.live.take(HOST, frame(commandId, 3, "owner/.claude/projects/app/1f"));
    expect(textOf((await ask(f, path)).output.stdout)).not.toContain("projects");
    await f.live.take(HOST, frame(commandId, 4, '0c.jsonl"}\nnext line\n'));
    const shown = textOf((await ask(f, path)).output.stdout);
    expect(shown).not.toContain("projects");
    expect(shown).toContain("next line\n");
    f.as("owner");
    expect(textOf((await ask(f, path)).output.stdout)).toContain("projects/app/1f0c.jsonl");
  });
});

describe("[TC-PDAUTO-372] what the page that asks once a second is told", () => {
  it("[TC-PDAUTO-372] a text that did not change is not sent again", async () => {
    const f = await teamFixture();
    const { path, commandId } = await underWay(f);
    f.as("owner");
    const first = (await ask(f, path)).output;
    const again = (await ask(f, `${path}?since=${encodeURIComponent(first.version ?? "")}`)).output;
    expect(again).toEqual({ state: "live", connected: true, version: first.version, unchanged: true });
    await f.live.take(HOST, frame(commandId, 1, "more\n"));
    const changed = (await ask(f, `${path}?since=${encodeURIComponent(first.version ?? "")}`)).output;
    expect(textOf(changed.stdout)).toEndWith("more\n");
    expect(changed.version).not.toBe(first.version);
  });

  it("[TC-PDAUTO-372] a step that ended says so and shows nothing more", async () => {
    const f = await teamFixture();
    const { path, stepId } = await underWay(f);
    await f.db.getRepository(WorkflowStep).update({ id: stepId }, { status: "succeeded" });
    f.as("owner");
    expect((await ask(f, path)).output).toEqual({ state: "ended", connected: false, version: null });
  });

  const step = { nodeType: "host.exec", status: "waiting", dispatchId: "c", hostId: HOST } as const;
  const view = (read: ReturnType<Parameters<typeof liveStepView>[1]["live"]["read"]>, commands: { execOutput: boolean; jobs: boolean } | null, connected = true, over: Partial<typeof step> = {}) =>
    liveStepView({ ...step, ...over }, { live: { read: () => read }, registry: { isConnected: () => connected, commandAbility: () => commands } }, { withheld: false });

  it("[TC-PDAUTO-374] an agent that cannot send it is told apart from a command that printed nothing, and from a host that is off", () => {
    const [able, old] = [{ execOutput: true, jobs: false }, { execOutput: false, jobs: false }];
    expect(view({ asked: false, text: null }, able).state).toBe("unsupported");
    // After the server started again nothing is known of the command; the agent still says what it can do.
    expect(view({ asked: null, text: null }, old).state).toBe("unsupported");
    expect(view({ asked: null, text: null }, able)).toEqual({ state: "live", connected: true, version: null, stdout: [], stderr: [] });
    expect(view({ asked: null, text: null }, null, false)).toMatchObject({ state: "live", connected: false, stdout: [] });
  });

  it("[TC-PDAUTO-371] a step of another kind has none, whatever it waits for", () => {
    expect(view({ asked: true, text: { version: "1", stdout: [{ text: SAID, missing: false }], stderr: [] } }, null, true, { nodeType: "agent.judge" } as never).state).toBe("ended");
  });
});
