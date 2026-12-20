import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";

import { muxActivitySchema } from "@pdmux/protocol";

import { AutomationSlots } from "../automation/automation-slots";
import { RUN_CONVERSATION, runHarnesses, STREAM, type RunHarness } from "./agent-run.fixture";
import { engineFlow, HOST, ORG, OWNER } from "./engine.fixture";
import { WorkflowStep } from "./workflow.entity";
import { runForReader } from "./workflows.service";

/** An `agent.run` that goes on in the conversation of an earlier one of its run (`resume`). */
const made = runHarnesses();
afterEach(() => mock.restore());
type Json = Record<string, unknown>;
const run = (id: string, config: Json = {}, over: Json = {}): Json => ({ id, type: "agent.run", config: { prompt: `Do ${id}`, timeLimitMinutes: 60, ...config }, ...over });
const plan = (config: Json = {}): Json => run("plan", { hostId: HOST, cwd: "app", permissionMode: "plan", ...config });
const work = (config: Json = {}, over: Json = {}): Json => run("work", { resume: "plan", ...config }, over);
const both = (nodes: Json[] = [plan(), work()], extra: Json = {}): Json => engineFlow(nodes, nodes.map((node, index) => [index === 0 ? "start" : String(nodes[index - 1]!.id), String(node.id)]), extra);
/**
 * ⚠ AS CLAUDE CODE 2.1.353 ANSWERED ON 2026-12-19: a resumed run keeps the conversation's id and says what the whole conversation
 * has cost so far.
 */
const printed = (total: number, conversation = RUN_CONVERSATION): string => STREAM.replaceAll(RUN_CONVERSATION, conversation).replace(/"total_cost_usd":[\d.]+/, `"total_cost_usd":${total}`);
/** The newest job ends well. */
const ends = async (h: RunHarness, total: number, fields: Json = {}): Promise<void> => {
  h.host.end(h.host.starts.at(-1)!.jobId, { stdout: printed(total), ...fields });
  await h.hear();
};
const argsOf = (h: RunHarness, index: number): string[] => h.host.starts[index]?.args ?? [];
const after = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];
const stepOf = async (h: RunHarness, runId: string, nodeId = "work") => (await h.steps(runId)).get(nodeId);

describe("an agent.run that goes on in an earlier one's conversation", () => {
  it("[TC-PDAUTO-528] works in the same conversation, on the same host and in the same folder, with its own prompt, mode and time", async () => {
    const h = await made();
    const { runId } = await h.start(both([plan({ model: "opus" }), work({ permissionMode: "acceptEdits", timeLimitMinutes: 120 })]));
    await h.hear();
    expect(argsOf(h, 0)).not.toContain("--resume");
    await ends(h, 0.5);
    const [first, second] = h.host.starts;
    expect(second).toMatchObject({ command: "claude", cwd: "app", stdin: "Do work" });
    expect(first?.cwd).toBe("app");
    expect(after(argsOf(h, 1), "--resume")).toBe(RUN_CONVERSATION);
    expect(after(argsOf(h, 1), "--permission-mode")).toBe("acceptEdits");
    expect(argsOf(h, 1)).not.toContain("--model");
    expect(argsOf(h, 1)).not.toContain("--fork-session");
    expect(second?.timeoutMs).toBeGreaterThan(119 * 60_000);
    await ends(h, 0.75);
    expect(await stepOf(h, runId)).toMatchObject({ status: "succeeded", hostId: HOST, output: { conversationId: RUN_CONVERSATION, cwd: "app" } });
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-528] a start that is sent again after a restart goes on in the same one", async () => {
    const h = await made();
    const { runId } = await h.start(both());
    await h.hear();
    h.host.end(h.jobId(), { stdout: printed(0.5) });
    // The second start is lost on a connection that is already dead, and then the server starts again.
    const [state] = h.host.outbox.splice(0);
    h.host.deaf = true;
    await h.engine.agentRuns.take(HOST, state!);
    await h.drain();
    expect(h.host.starts).toHaveLength(1);
    const job = (await stepOf(h, runId))?.dispatchId;
    expect(job).toBeString();
    h.loseQueue();
    await h.back();
    await h.later(60_000);
    expect(h.host.starts).toHaveLength(2);
    expect(h.host.starts[1]).toMatchObject({ jobId: job!, cwd: "app" });
    expect(after(argsOf(h, 1), "--resume")).toBe(RUN_CONVERSATION);
  });

  it("[TC-PDAUTO-528] goes on after a step that failed, and a step tried again goes on where the attempt before stopped", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([plan(), work({}, { retry: { attempts: 1, delayMs: 5_000 } })], [["start", "plan"], ["plan", "work", "failure"]]));
    await h.hear();
    await ends(h, 0.5, { exitCode: 1 });
    expect(h.host.starts).toHaveLength(2);
    await ends(h, 0.75, { exitCode: 1 });
    await h.later(5 * 60_000);
    expect(h.host.starts).toHaveLength(3);
    expect(argsOf(h, 2)).toEqual(argsOf(h, 1));
    await ends(h, 1);
    expect(await stepOf(h, runId)).toMatchObject({ status: "succeeded", attempt: 1, output: { costUsd: 0.25, totalCostUsd: 1, previousAttempts: [{ costUsd: 0.25, conversationId: RUN_CONVERSATION }] } });
  });

  it("[TC-PDAUTO-528] a run that continues another goes on in the conversation of the step it took over, and counts only what is new", async () => {
    const h = await made();
    const { runId } = await h.start(both());
    await h.hear();
    await ends(h, 0.5);
    await ends(h, 0.75, { exitCode: 1 });
    expect((await h.run(runId)).status).toBe("failed");
    const next = await h.service.continueRun(ORG, runId, OWNER, { nodeId: "work", confirm: true });
    await h.hear();
    expect(after(argsOf(h, 2), "--resume")).toBe(RUN_CONVERSATION);
    expect(h.host.starts[2]).toMatchObject({ cwd: "app", stdin: "Do work" });
    await ends(h, 1);
    expect((await stepOf(h, next.id))?.output).toMatchObject({ costUsd: 0.25, totalCostUsd: 1 });
    expect(await h.service.getRun(ORG, next.id)).toMatchObject({ status: "succeeded", agentRunCostUsd: 0.25 });
  });

  it("[TC-PDAUTO-528] in a repeat group it is the same pass's conversation", async () => {
    const h = await made();
    const group = { id: "again", type: "repeat", config: { max: 2 } };
    await h.start(engineFlow([group, plan(), work()].map((node) => (node.id === "again" ? node : { ...node, group: "again" })), [["start", "again"], ["plan", "work"], ["work", "again"]]));
    await h.hear();
    const talks = [RUN_CONVERSATION, "7c1f0000-2222-4222-8222-000000000002"];
    for (const [pass, talk] of talks.entries()) {
      await ends(h, 0.5, { stdout: printed(0.5, talk) });
      expect(after(argsOf(h, pass * 2 + 1), "--resume"), `pass ${pass + 1}`).toBe(talk);
      await ends(h, 0.75, { stdout: printed(0.75, talk) });
    }
    expect(h.host.starts).toHaveLength(4);
  });

  it("[TC-PDAUTO-528] a dry run starts neither, and says whose conversation it would have gone on in", async () => {
    const h = await made();
    const { runId } = await h.start(both([plan(), work(), run("finish", { resume: "work" })]), { dryRun: true });
    for (const [id, resume] of [["work", "plan"], ["finish", "work"]] as const) {
      expect(await stepOf(h, runId, id)).toMatchObject({ status: "succeeded", output: { sent: false, wouldSend: { kind: "agent-run", host: "build-1", cwd: null, resume } } });
    }
    expect(h.host.frames).toEqual([]);
  });

  it("[TC-PDAUTO-528] the folder is not for who may not learn where a conversation is kept", async () => {
    const h = await made();
    const { runId } = await h.start(both([plan({ cwd: "secret/place" }), work()]));
    await h.hear();
    await ends(h, 0.5);
    for (const ended of [false, true]) {
      const own = await h.service.getRun(ORG, runId);
      expect(JSON.stringify(own.steps)).toContain("secret/place");
      const { definition: _as_written, ...shown } = runForReader(own, false);
      expect(JSON.stringify(shown), String(ended)).not.toContain("secret/place");
      if (!ended) await ends(h, 0.75);
    }
  });
});

describe("plan, a person's yes, then work that asks nothing", () => {
  const ask = { id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] } };
  const flow = (extra: Json = {}): Json => engineFlow([plan(), ask, work({ permissionMode: "bypass" })], [["start", "plan"], ["plan", "ask"], ["ask", "work", "go"]], extra);

  it("[TC-PDAUTO-529] starts with bypass only after the answer, in a workflow a fleet administrator saved", async () => {
    const h = await made();
    await expect(h.start(flow())).rejects.toMatchObject({ details: { issues: [{ code: "BYPASS_NOT_ALLOWED", nodeId: "work" }] } });
    const { runId, workflowId } = await h.start(flow({ allowBypass: true }));
    await h.hear();
    expect(after(argsOf(h, 0), "--permission-mode")).toBe("plan");
    await ends(h, 0.5);
    expect(h.host.starts).toHaveLength(1);
    await h.engine.decide((await stepOf(h, runId, "ask"))!, "go", { id: OWNER.id, name: OWNER.name, person: true });
    await h.hear();
    expect(argsOf(h, 1)).toContain("--dangerously-skip-permissions");
    expect(after(argsOf(h, 1), "--resume")).toBe(RUN_CONVERSATION);
    await ends(h, 0.75);
    expect((await h.run(runId)).status).toBe("succeeded");

    // ⚠ LOOKED AT AGAIN WHEN THE STEP RUNS: the administrator's yes was taken back while the person read the plan.
    const second = await h.again(workflowId);
    await h.hear();
    await ends(h, 0.5);
    await h.versions().update({ id: (await h.run(second)).versionId }, { allowBypassSetById: null });
    await h.engine.decide((await stepOf(h, second, "ask"))!, "go", { id: OWNER.id, name: OWNER.name, person: true });
    await h.hear();
    expect(await stepOf(h, second)).toMatchObject({ status: "failed", code: "BYPASS_NOT_ALLOWED" });
    expect(h.host.starts).toHaveLength(3);
  });
});

describe("a conversation that cannot be gone on in", () => {
  it("[TC-PDAUTO-530] is not there: the step before ended without one", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([plan(), work()], [["start", "plan"], ["plan", "work", "failure"]]));
    await h.hear();
    await ends(h, 0, { exitCode: 1, stdout: "no such model\n" });
    expect(await stepOf(h, runId)).toMatchObject({ status: "failed", code: "AGENT_RUN_NO_CONVERSATION", message: expect.stringContaining("plan left no conversation") });
    expect(h.host.starts).toHaveLength(1);
  });

  it("[TC-PDAUTO-530] is not there: a person passed the step before over", async () => {
    const h = await made();
    const { runId } = await h.start(both());
    await h.hear();
    h.host.jobs.set(h.jobId(), h.host.state(h.jobId(), { state: "lost" }));
    await h.back();
    expect(await stepOf(h, runId, "plan")).toMatchObject({ status: "needs-attention" });
    const now = await h.run(runId);
    await h.engine.skipStep(now, (await stepOf(h, runId, "plan"))!, now.revision, { id: OWNER.id, name: OWNER.name });
    await h.hear();
    expect(await stepOf(h, runId)).toMatchObject({ status: "failed", code: "AGENT_RUN_NO_CONVERSATION", message: expect.stringContaining("plan left no conversation") });
    expect(h.host.starts).toHaveLength(1);
  });

  it("[TC-PDAUTO-589] is there with its folder when the step before ended after its stop could not be confirmed", async () => {
    const h = await made();
    const { runId } = await h.start(both());
    await h.hear();
    h.host.stubborn = true;
    await h.later(62 * 60_000);
    await h.later(60_000);
    expect(await stepOf(h, runId, "plan")).toMatchObject({ status: "needs-attention", code: "JOB_STOP_UNCONFIRMED" });
    h.host.stubborn = false;
    await ends(h, 0.5);
    const plan = (await stepOf(h, runId, "plan"))!;
    expect(plan.output).toMatchObject({ conversationId: RUN_CONVERSATION, cwd: "app", jobId: h.jobId(), command: "claude", endedAt: expect.any(String), goneAt: expect.any(String) });
    const now = await h.run(runId);
    await h.engine.skipStep(now, plan, now.revision, { id: OWNER.id, name: OWNER.name });
    await h.hear();
    expect(h.host.starts).toHaveLength(2);
    expect(h.host.starts[1]).toMatchObject({ cwd: "app", stdin: "Do work" });
    expect(after(argsOf(h, 1), "--resume")).toBe(RUN_CONVERSATION);
  });

  it("[TC-PDAUTO-530] is on a host that is outside the workflow's scope by now", async () => {
    let tags = ["build"];
    const h = await made(() => ({ tags }));
    const { runId } = await h.start(both(undefined, { hostScope: { tags: ["build"] } }));
    await h.hear();
    tags = [];
    await ends(h, 0.5);
    expect(await stepOf(h, runId)).toMatchObject({ status: "failed", code: "HOST_OUT_OF_SCOPE" });
    expect(h.host.starts).toHaveLength(1);
  });

  it("[TC-PDAUTO-530] was had before pdmux kept its folder: that is said, and not that there was none", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([plan(), { id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] } }, work()], [["start", "plan"], ["plan", "ask"], ["ask", "work", "go"]]));
    await h.hear();
    await ends(h, 0.5);
    const before = (await stepOf(h, runId, "plan"))!;
    const { cwd: _not_kept_then, ...output } = before.output!;
    await h.versions().manager.getRepository(WorkflowStep).update({ id: before.id }, { output: output as never });
    await h.engine.decide((await stepOf(h, runId, "ask"))!, "go", { id: OWNER.id, name: OWNER.name, person: true });
    await h.hear();
    const refused = await stepOf(h, runId);
    expect(refused?.message).toContain("before pdmux kept the folder");
    expect(refused).toMatchObject({ status: "failed", code: "AGENT_RUN_NO_CONVERSATION" });
    expect(h.host.starts).toHaveLength(1);
  });

  it("[TC-PDAUTO-530] is worked in by another step: of two that go on in it at once, one starts", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([plan(), work(), run("beside", { resume: "plan" })], [["start", "plan"], ["plan", "work"], ["plan", "beside"]]));
    await h.hear();
    await ends(h, 0.5);
    expect(h.host.starts).toHaveLength(2);
    const steps = await h.steps(runId);
    expect([steps.get("work")?.status, steps.get("beside")?.status].sort()).toEqual(["cancelled", "failed"]);
    const refused = [steps.get("work"), steps.get("beside")].find((step) => step?.status === "failed");
    expect(refused).toMatchObject({ code: "AGENT_RUN_CONVERSATION_BUSY", message: expect.stringContaining("another step") });
  });

  it("[TC-PDAUTO-530] of two that begin at the same moment exactly one starts, and with equal retries both come to their turn", async () => {
    for (const retry of [undefined, { attempts: 3, delayMs: 5_000 }]) {
      const h = await made();
      const { runId } = await h.start(engineFlow([plan(), work({}, retry ? { retry } : {}), run("beside", { resume: "plan" }, retry ? { retry } : {})], [["start", "plan"], ["plan", "work"], ["plan", "beside"]]));
      await h.hear();
      h.host.end(h.jobId(), { stdout: printed(0.5) });
      await h.engine.agentRuns.take(HOST, h.host.outbox.splice(0)[0]!);
      // ⚠ BOTH ARE ABOUT TO TAKE THEIR PLACE BEFORE EITHER DOES, and have it before either writes its job down. Left to itself, one is
      // always a query ahead here and done before the other looks: on one SQLite connection the two would never meet.
      const { claimOne } = AutomationSlots.prototype;
      const meets = (): (() => Promise<void>) => {
        const both = Promise.withResolvers<void>();
        let here = 0;
        return () => { if (++here === 2) both.resolve(); return both.promise; };
      };
      const [about, have] = [meets(), meets()];
      const met = spyOn(AutomationSlots.prototype, "claimOne").mockImplementation(async function (this: AutomationSlots, ...asked) {
        await about();
        const place = await claimOne.apply(this, asked);
        await have();
        return place;
      });
      await h.rush();
      expect(met).toHaveBeenCalledTimes(2);
      met.mockRestore();
      expect(h.host.starts).toHaveLength(2);
      const steps = await h.steps(runId);
      expect([steps.get("work"), steps.get("beside")].filter((step) => step?.code === "AGENT_RUN_CONVERSATION_BUSY")).toHaveLength(1);
      if (!retry) continue;
      await ends(h, 0.75);
      await h.later(5 * 60_000);
      expect(h.host.starts).toHaveLength(3);
      await ends(h, 1);
      expect((await h.run(runId)).status).toBe("succeeded");
    }
  });

  it("[TC-PDAUTO-530] with a retry it waits for the other to finish, and has its place on the host only then", async () => {
    const h = await made();
    const { runId } = await h.start(engineFlow([plan(), work({}, { retry: { attempts: 3, delayMs: 5_000 } }), run("beside", { resume: "plan" }, { retry: { attempts: 3, delayMs: 5_000 } })], [["start", "plan"], ["plan", "work"], ["plan", "beside"]]));
    await h.hear();
    await ends(h, 0.5);
    expect(h.host.starts).toHaveLength(2);
    await ends(h, 0.75);
    await h.later(5 * 60_000);
    expect(h.host.starts).toHaveLength(3);
    expect(after(argsOf(h, 2), "--resume")).toBe(RUN_CONVERSATION);
    await ends(h, 1);
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  const opened = (open: string | null): never => ({
    sessions: [{ name: "w1", backend: "tmux", tmuxId: "$1", attached: 1, windows: 1, activity: muxActivitySchema.parse({ state: "idle", source: "hook", profile: "claude", since: 1, ...(open ? { conversation: { id: open } } : {}) }) }],
  }) as never;

  it("[TC-PDAUTO-568] is asked for again when a start the host never had is sent once more: a person may have opened it, or a job gone on in it", async () => {
    for (const by of ["a session", "another step"]) {
      let open: string | null = null;
      const h = await made(() => opened(open));
      const { runId } = await h.start(engineFlow([plan(), work({}, { retry: { attempts: 1, delayMs: 5_000 } }), run("beside", { hostId: HOST })], [["start", "plan"], ["start", "beside"], ["plan", "work"]]));
      await h.hear();
      const [first, beside] = h.host.starts[0]?.stdin === "Do plan" ? h.host.starts : [...h.host.starts].reverse();
      // The connection dies as the start is sent.
      h.host.end(first!.jobId, { stdout: printed(0.5) });
      const [state] = h.host.outbox.splice(0);
      h.host.deaf = true;
      await h.engine.agentRuns.take(HOST, state!);
      await h.drain();
      const sent = (await stepOf(h, runId))?.dispatchId;
      expect(sent, by).toBeString();
      const steps = h.versions().manager.getRepository(WorkflowStep);
      const other = (await stepOf(h, runId, "beside"))!;
      const job = other.output!.job as Json;
      if (by === "a session") open = RUN_CONVERSATION;
      else await steps.update({ id: other.id }, { output: { ...other.output, job: { ...job, resumed: RUN_CONVERSATION } } as never });
      await h.back();
      expect(h.host.starts, by).toHaveLength(2);
      expect(await stepOf(h, runId), by).toMatchObject({ status: "queued", attempt: 1, code: "AGENT_RUN_CONVERSATION_BUSY", message: expect.stringContaining(by) });
      open = null;
      h.host.end(beside!.jobId, { stdout: printed(0.1, "7c1f0000-2222-4222-8222-000000000002") });
      await h.hear();
      await h.later(5 * 60_000);
      expect(h.host.starts, by).toHaveLength(3);
      expect(after(argsOf(h, 2), "--resume"), by).toBe(RUN_CONVERSATION);
      expect(h.host.starts[2]?.jobId, by).not.toBe(sent!);
      // Its place went back with the job that was not sent: the host was never asked to stop that one.
      expect(h.host.frames.filter((frame) => frame.id === sent && frame.type === "jobStop"), by).toEqual([]);
    }
  });

  it("[TC-PDAUTO-530] is open in a session on the host", async () => {
    let open: string | null = null;
    const h = await made(() => opened(open));
    const flow = both([plan(), work({}, { retry: { attempts: 1, delayMs: 5_000 } })]);
    const { runId } = await h.start(flow);
    await h.hear();
    open = RUN_CONVERSATION;
    await ends(h, 0.5);
    expect(h.host.starts).toHaveLength(1);
    // Another conversation in it is nobody's business.
    open = "7c1f0000-2222-4222-8222-000000000002";
    await h.later(5 * 60_000);
    expect(h.host.starts).toHaveLength(2);
    await ends(h, 0.75);
    expect(await stepOf(h, runId)).toMatchObject({ status: "succeeded", attempt: 1 });
  });
});

describe("what a resumed step cost", () => {
  it("[TC-PDAUTO-531] is what the conversation grew by, and the run cost what the conversation did", async () => {
    const h = await made();
    const { runId } = await h.start(both([plan(), work(), run("finish", { resume: "work" })]));
    await h.hear();
    await ends(h, 0.5);
    await ends(h, 0.75);
    await ends(h, 2);
    const detail = await h.service.getRun(ORG, runId);
    expect(detail).toMatchObject({ status: "succeeded", agentRunCostUsd: 2 });
    expect((await stepOf(h, runId, "plan"))?.output).toMatchObject({ costUsd: 0.5 });
    expect((await stepOf(h, runId, "plan"))?.output).not.toHaveProperty("totalCostUsd");
    expect((await stepOf(h, runId))?.output).toMatchObject({ costUsd: 0.25, totalCostUsd: 0.75 });
    expect((await stepOf(h, runId, "finish"))?.output).toMatchObject({ costUsd: 1.25, totalCostUsd: 2 });
  });

  it("[TC-PDAUTO-590] a CLI that counts each run from zero adds nothing, and the step and its attempt say why", async () => {
    const h = await made();
    const { runId } = await h.start(both([plan(), work({}, { retry: { attempts: 1, delayMs: 5_000 } })]));
    await h.hear();
    await ends(h, 0.5);
    await ends(h, 0.2, { exitCode: 1, stdout: printed(0.2).replace('"is_error":false', '"is_error":true') });
    await h.later(5 * 60_000);
    await ends(h, 0.3);
    const below = { code: "REPORT_TOTAL_BELOW", message: expect.any(String) };
    const { output } = (await stepOf(h, runId))!;
    expect(output).toMatchObject({ costUsd: 0, totalCostUsd: 0.3, reportProblem: below, previousAttempts: [{ costUsd: 0, reportProblem: below }] });
    expect((await stepOf(h, runId, "plan"))?.output).not.toHaveProperty("reportProblem");
    expect(await h.service.getRun(ORG, runId)).toMatchObject({ status: "succeeded", agentRunCostUsd: 0.5 });
  });

  it("[TC-PDAUTO-590] the first run of a conversation says what it cost as the CLI did, however many digits that has", async () => {
    for (const total of [0.10296600000000002, 0.102966, 0]) {
      const h = await made();
      const { runId } = await h.start(both([plan()]));
      await h.hear();
      await ends(h, total);
      const { output } = (await stepOf(h, runId, "plan"))!;
      expect(output).toMatchObject({ costUsd: total });
      expect(output, String(total)).not.toHaveProperty("totalCostUsd");
    }
  });

  it("[TC-PDAUTO-531] an end that comes twice, and one that comes after its step gave the job up, count once", async () => {
    const h = await made();
    const { runId } = await h.start(both());
    await h.hear();
    await ends(h, 0.5);
    h.host.stubborn = true;
    await h.later(62 * 60_000);
    await h.later(60_000);
    expect(await stepOf(h, runId)).toMatchObject({ status: "needs-attention", code: "JOB_STOP_UNCONFIRMED" });
    h.host.stubborn = false;
    h.host.end(h.host.starts[1]!.jobId, { stdout: printed(0.75) });
    h.host.outbox.push(...h.host.outbox);
    await h.hear();
    expect(await stepOf(h, runId)).toMatchObject({ output: { costUsd: 0.25, totalCostUsd: 0.75, goneAt: expect.any(String) } });
    expect(await h.service.getRun(ORG, runId)).toMatchObject({ agentRunCostUsd: 0.75 });
  });
});
