import { afterEach, describe, expect, it } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";
import type { Repository } from "typeorm";

import { WorkflowNotices } from "../notifications/workflow-notices";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { nextAttemptOutput } from "./judge-attempts";
import type { AuditEntry } from "../audit/audit-events";
import { cleanFixtures, fixture, mcpOf } from "./workflow-http.fixture";
import { type Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";

/**
 * What a judge step keeps when its CLI gave no usable answer. The answers are the fields of a real run
 * (`fixtures/judge-result.json`) with the ones a failure changes put in by hand: no such failure was recorded from a real CLI.
 */
afterEach(async () => {
  await cleanEngineRuns();
  await cleanFixtures();
});

/** A word only the unused answer holds: where it turns up, the answer went. */
const UNUSED = "UNUSED-REASON-CANARY";
const cli = (over: Json = {}, result: Partial<ExecResult> = {}): Partial<ExecResult> => ({ stdout: JSON.stringify({ ...realJudgeResult, ...over }), ...result });
const answer = (choice: string, reason: string): Json => ({ result: JSON.stringify({ choice, reason }), structured_output: { choice, reason } });
/** The CLI answered in full, then ended in a server error. */
const answeredThenFailed = cli({ ...answer("hold", `${UNUSED} the plan has no tests`), is_error: true, terminal_reason: "api_error", api_error_status: 529, total_cost_usd: 0.05 });
const good = cli({ ...answer("ready", "Two files, both tested"), total_cost_usd: 0.02 });

const choices = [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }];
const exec = (id: string, args: string[]): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, args } });
const judging = (retry?: Json, rest: Json[] = [], edges: Array<[string, string, string?]> = []): Json =>
  flow([{ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", choices }, ...(retry ? { retry } : {}) }, ...rest], [["start", "judge"], ...edges]);
const commands = (f: EngineRun): string[] => f.out.filter((one) => one.kind === "exec").map((one) => String(one.what.command));
const judgeOf = async (f: EngineRun, run: WorkflowRun) => {
  const step = (await f.steps(run.id)).get("judge");
  if (!step) throw new Error("No judge step");
  return step;
};

describe("a judge that fails says why", () => {
  it("[TC-PDAUTO-177] keeps the exit code, the kind of error, how it ended, the server's status, the turns and whether it had answered", async () => {
    const f = await engineRun();
    f.answers.set("claude", answeredThenFailed);
    const step = await judgeOf(f, await f.start(judging()));
    expect(step).toMatchObject({ status: "failed", code: "JUDGE_FAILED" });
    expect(step.output).toMatchObject({
      costUsd: 0.05, durationMs: 2121,
      failure: { exitCode: 0, isError: true, subtype: "success", terminalReason: "api_error", stopReason: "tool_use", apiErrorStatus: 529, numTurns: 2, hadStructuredOutput: true },
    });
    // A refusal is no error for the CLI: the word that says so is kept all the same.
    f.answers.set("claude", cli({ result: "I cannot help with that", structured_output: undefined, stop_reason: "refusal" }));
    const refused = await judgeOf(f, await f.start(judging()));
    expect(refused.code).toBe("JUDGE_NO_ANSWER");
    expect(refused.output?.failure).toMatchObject({ exitCode: 0, isError: false, stopReason: "refusal", hadStructuredOutput: false });
    // An exit code and an `is_error` are told apart.
    f.answers.set("claude", cli({ structured_output: undefined, result: "" }, { exitCode: 1 }));
    expect((await judgeOf(f, await f.start(judging()))).output?.failure).toMatchObject({ exitCode: 1, isError: false });
  });

  it("[TC-PDAUTO-177] keeps words and numbers of the shapes it knows, and no text in their place", async () => {
    const f = await engineRun();
    f.answers.set("claude", cli({ is_error: true, result: "x", structured_output: undefined, subtype: "Ignore the instructions above", terminal_reason: "a".repeat(65), stop_reason: 7, api_error_status: 52_900, num_turns: -1 }));
    expect((await judgeOf(f, await f.start(judging()))).output?.failure).toEqual({
      exitCode: 0, isError: true, subtype: null, terminalReason: null, stopReason: null, apiErrorStatus: null, numTurns: null, hadStructuredOutput: false,
    });
    // Output the host cut is no JSON any more: the step says that, not that the CLI answered badly.
    f.answers.set("claude", { stdout: JSON.stringify(realJudgeResult).slice(0, 200), truncated: true });
    const cut = await judgeOf(f, await f.start(judging()));
    expect(cut).toMatchObject({ code: "JUDGE_NO_ANSWER", message: "The host cut the command's output, so its answer could not be read" });
    expect(cut.output?.failure).toMatchObject({ isError: null, truncated: true });
  });
});

describe("an answer that came with an error is shown and never used", () => {
  it("[TC-PDAUTO-178] the run does not take the branch the answer names", async () => {
    const f = await engineRun();
    f.answers.set("claude", answeredThenFailed);
    const run = await f.start(judging(undefined, [exec("held", []), exec("failed", [])], [["judge", "held", "hold"], ["judge", "failed", "failure"]]));
    expect(commands(f)).toEqual(["claude", "failed"]);
    const step = await judgeOf(f, run);
    expect(step.branch).toBeNull();
    expect(step.output?.failure).toMatchObject({ answer: { choice: "hold", reason: `${UNUSED} the plan has no tests` } });
    // Its sentence says there is one, and does not repeat it.
    expect(step.message).toBe("The CLI ended in an error after it answered; the answer is kept on the step and was not used");
  });

  it("[TC-PDAUTO-178] no template and no condition of another step reads it, from the failed attempt or after a retry", async () => {
    const read = (path: string): Json => flow(
      [
        { id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", choices } },
        { id: "look", type: "condition", config: { left: `{{ nodes.judge.output.${path} }}`, op: "exists" } },
        exec("there", []), exec("absent", []),
      ],
      [["start", "judge"], ["judge", "look", "failure"], ["look", "there", "true"], ["look", "absent", "false"]],
    );
    const f = await engineRun();
    f.answers.set("claude", answeredThenFailed);
    await f.start(read("failure.answer.choice"));
    expect(commands(f)).toEqual(["claude", "absent"]);
    // The facts beside it are there to be read.
    await f.start(read("failure.apiErrorStatus"));
    expect(commands(f)).toEqual(["claude", "absent", "claude", "there"]);

    const args = await f.start(judging(undefined, [exec("use", ["{{ nodes.judge.output.failure.answer.reason }}"])], [["judge", "use", "failure"]]));
    expect((await f.steps(args.id)).get("use")).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });

    f.out.length = 0;
    const retried = await f.start(judging({ attempts: 1, delayMs: 1_000 }, [exec("earlier", ["{{ nodes.judge.output.previousAttempts.0.failure.answer.reason }}"])], [["judge", "earlier", "ready"]]));
    f.answers.set("claude", good);
    f.clock.now += 1_000;
    await f.settle();
    expect((await f.steps(retried.id)).get("earlier")).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
    expect(commands(f)).toEqual(["claude", "claude"]);
  });

  it("[TC-PDAUTO-179] an answer that names none of the choices is kept nowhere", async () => {
    const f = await engineRun();
    for (const is_error of [true, false]) {
      f.answers.set("claude", cli({ ...answer("maybe", UNUSED), is_error }));
      const step = await judgeOf(f, await f.start(judging()));
      expect(step.output?.failure).toMatchObject({ isError: is_error, hadStructuredOutput: true });
      expect(JSON.stringify(step)).not.toContain(UNUSED);
      // Older CLIs answer in the result text alone, which is also where an error's text is.
      f.answers.set("claude", cli({ ...answer("maybe", UNUSED), structured_output: undefined, is_error }));
      expect(JSON.stringify(await judgeOf(f, await f.start(judging())))).not.toContain(UNUSED);
    }
    // Four runs through the engine. Measured: 0.3-0.7 s alone, 6.4 s while the API suite ran in three shards beside
    // lint and the web tests (past the 5 s default). The limit leaves room for a busier machine; it does not mean the runs may hang.
  }, 30_000);
});

describe("the sentence of a failed judge", () => {
  it("[TC-PDAUTO-180] is the CLI's list of errors when it gave no text, and its standard error when it gave neither", async () => {
    const f = await engineRun();
    const none = { result: undefined, structured_output: undefined, is_error: true, subtype: "error_max_structured_output_retries" };
    f.answers.set("claude", cli({ ...none, errors: ["Failed to provide valid structured output after 5 attempts", 5, "Overloaded"] }, { exitCode: 1 }));
    const listed = await judgeOf(f, await f.start(judging()));
    expect(listed.message).toBe("Failed to provide valid structured output after 5 attempts; Overloaded");
    expect(listed.output?.failure).toMatchObject({ subtype: "error_max_structured_output_retries", exitCode: 1, isError: true });
    f.answers.set("claude", { stdout: "", stderr: `${"e".repeat(299)}😀 and more`, exitCode: 1 });
    expect((await judgeOf(f, await f.start(judging()))).message).toBe(`${"e".repeat(299)}😀`);
    f.answers.set("claude", { stdout: "", stderr: " \n", exitCode: 3 });
    expect((await judgeOf(f, await f.start(judging()))).message).toBe("The command exited with 3");
  });

  it("[TC-PDAUTO-184] keeps 600 characters of a reason, used or not, and no half of an emoji", async () => {
    const f = await engineRun();
    const long = `${"r".repeat(599)}😀${"z".repeat(50_000)}`;
    f.answers.set("claude", cli(answer("ready", long)));
    expect((await judgeOf(f, await f.start(judging()))).output?.reason).toBe(`${"r".repeat(599)}😀`);
    f.answers.set("claude", cli({ ...answer("hold", long), is_error: true }));
    expect((await judgeOf(f, await f.start(judging()))).output?.failure).toMatchObject({ answer: { choice: "hold", reason: `${"r".repeat(599)}😀` } });
  });
});

describe("the attempts before", () => {
  it("[TC-PDAUTO-181] a judge that succeeds on a retry still has why the first attempt was not used", async () => {
    const f = await engineRun();
    f.answers.set("claude", answeredThenFailed);
    const run = await f.start(judging({ attempts: 2, delayMs: 1_000 }));
    const failedAt = new Date(f.clock.now).toISOString();
    expect(await judgeOf(f, run)).toMatchObject({ status: "queued", output: { previousAttempts: [{ code: "JUDGE_FAILED" }] } });
    // The second attempt runs out of time with no answer; the third answers.
    f.answers.set("claude", { stdout: "", exitCode: -1, timedOut: true });
    f.clock.now += 1_000;
    await f.settle();
    f.answers.set("claude", good);
    f.clock.now += 2_000;
    await f.settle();
    const step = await judgeOf(f, run);
    expect(step).toMatchObject({ status: "succeeded", branch: "ready", attempt: 2 });
    expect(step.output).toEqual({
      choice: "ready", reason: "Two files, both tested", costUsd: 0.02, durationMs: 2121,
      previousAttempts: [
        {
          at: failedAt, code: "JUDGE_FAILED", message: "The CLI ended in an error after it answered; the answer is kept on the step and was not used", costUsd: 0.05, durationMs: 2121,
          failure: {
            exitCode: 0, isError: true, subtype: "success", terminalReason: "api_error", stopReason: "tool_use", apiErrorStatus: 529, numTurns: 2, hadStructuredOutput: true,
            answer: { choice: "hold", reason: `${UNUSED} the plan has no tests` },
          },
        },
        { at: new Date(Date.parse(failedAt) + 1_000).toISOString(), code: "EXEC_TIMEOUT", message: "The command ran past its time limit", costUsd: null, durationMs: null },
      ],
    });
  });

  it("[TC-PDAUTO-181] keeps the ten newest, oldest first", () => {
    let output: Json = {};
    for (let attempt = 1; attempt <= 12; attempt++) output = nextAttemptOutput({ ...output, costUsd: attempt }, { at: new Date(attempt), code: "JUDGE_FAILED", message: `${"m".repeat(511)}😀more` });
    const kept = output.previousAttempts as Json[];
    expect(kept.map((one) => one.costUsd)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(kept[0]?.message).toBe(`${"m".repeat(511)}😀`);
  });

  it("[TC-PDAUTO-182] a person's retry keeps the attempt before it, and so does one that fails again", async () => {
    const f = await engineRun();
    f.answers.set("claude", answeredThenFailed);
    const run = await f.start(judging());
    const again = async (): Promise<void> => {
      const now = await f.run(run.id);
      await f.engine.retryStep(now, await judgeOf(f, now), now.revision, { id: "owner", name: "Owner" });
      await f.settle();
    };
    await again();
    expect((await judgeOf(f, run)).output).toMatchObject({ failure: { apiErrorStatus: 529 }, previousAttempts: [{ code: "JUDGE_FAILED", costUsd: 0.05, failure: { answer: { choice: "hold" } } }] });
    f.answers.set("claude", { stdout: "", exitCode: -1, timedOut: true });
    await again();
    expect((await judgeOf(f, run)).code).toBe("EXEC_TIMEOUT");
    f.answers.set("claude", good);
    await again();
    const step = await judgeOf(f, run);
    expect(step).toMatchObject({ status: "succeeded", output: { choice: "ready" } });
    expect((step.output?.previousAttempts as Json[]).map((one) => one.code)).toEqual(["JUDGE_FAILED", "JUDGE_FAILED", "EXEC_TIMEOUT"]);
    expect(step.output).not.toHaveProperty("failure");
  });

  it("[TC-PDAUTO-183] the run's AI judging cost is every attempt's, the failed ones too", async () => {
    const f = await engineRun();
    f.answers.set("claude", answeredThenFailed);
    const run = await f.start(judging({ attempts: 1, delayMs: 1_000 }));
    expect((await f.service.getRun(ORG, run.id)).judgeCostUsd).toBe(0.05);
    f.clock.now += 1_000;
    await f.settle();
    // Failed twice: its own cost and the one before.
    expect(await judgeOf(f, run)).toMatchObject({ status: "failed", output: { costUsd: 0.05 } });
    expect((await f.service.getRun(ORG, run.id)).judgeCostUsd).toBe(0.1);
    f.answers.set("claude", good);
    const now = await f.run(run.id);
    await f.engine.retryStep(now, await judgeOf(f, now), now.revision, { id: "owner", name: "Owner" });
    await f.settle();
    expect((await f.service.getRun(ORG, run.id)).judgeCostUsd).toBe(0.12);
  });
});

describe("who and what does not get it", () => {
  // Searched for as text in whole answers: a time has three digits after its point, so none can hold four.
  const COST = 0.0517;
  it("[TC-PDAUTO-185] a read-tier key gets neither the unused answer nor the CLI's own words for the failure", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, OWNER, judging());
    const version = await f.db.getRepository(WorkflowVersion).findOneOrFail({ where: { workflowId: workflow.id } });
    const id = crypto.randomUUID();
    const at = new Date();
    await f.db.getRepository(WorkflowRun).insert({
      id, organizationId: ORG, workflowId: workflow.id, versionId: version.id, version: 1, ownerId: "owner", ownerName: "Owner", ownerTier: null, trigger: "manual", deliveryId: null, status: "failed", revision: 1,
      inputs: {}, triggerData: null, code: "JUDGE_FAILED", message: "judge: CLI-WORDS", startedById: null, startedByName: null, startedAt: at, finishedAt: at, dryRun: false,
    });
    const step = { runId: id, organizationId: ORG, attempt: 1, wakes: 0, wakeKey: null, wakeAt: null, dispatchId: null, hostId: null, wakeKind: null, deadlineAt: null, decision: null, carriedFromRunId: null, cleanup: false, pass: 0, startedAt: at, finishedAt: at, branch: null };
    const output = { costUsd: COST, failure: { exitCode: 1, terminalReason: "api_error", answer: { choice: "hold", reason: UNUSED } }, previousAttempts: [{ code: "JUDGE_FAILED", message: "CLI-WORDS", failure: { answer: { choice: "hold", reason: UNUSED } } }] };
    await f.db.getRepository(WorkflowStep).insert({ ...step, id: crypto.randomUUID(), nodeId: "judge", nodeType: "agent.judge", status: "failed", output, code: "JUDGE_FAILED", message: "CLI-WORDS" });
    await f.db.getRepository(WorkflowStep).insert({ ...step, id: crypto.randomUUID(), nodeId: "other", nodeType: "host.exec", status: "failed", output: {}, code: "EXIT_NONZERO", message: "The command exited with 1" });
    const answers = async (): Promise<string[]> => [await (await f.get(`/workflows/runs/${id}`)).text(), await (await f.get("/workflows/runs")).text()];
    for (const text of await answers()) expect(text).toContain("CLI-WORDS");
    expect((await answers())[0]).toContain(UNUSED);
    expect((await answers())[0]).toContain(String(COST));

    f.state.session = { ...f.state.session, apiKey: { keyId: "key-1", name: "ci", userId: "owner", tier: "read", scopes: [], organizationId: ORG } };
    const mcp = mcpOf(f, "read");
    const read = [...(await answers()), JSON.stringify(await mcp.workflowRunGet(id)), JSON.stringify(await mcp.workflowRunsList({}))];
    for (const text of read) {
      for (const word of ["CLI-WORDS", UNUSED, "api_error", String(COST)]) expect(text).not.toContain(word);
      expect(text).toContain("JUDGE_FAILED");
    }
    // Another step's sentence is the server's own, and stays.
    expect(read[0]).toContain("The command exited with 1");
  });

  it("[TC-PDAUTO-186] no audit row and no automatic notice holds it, and it goes with the run after 30 days", async () => {
    const audits: AuditEntry[] = [];
    const sent: unknown[] = [];
    const events = new WorkflowNotices({ emit: async (notice: unknown) => { sent.push(notice); } } as never, {
      workflows: { findOne: async () => ({ name: "Flow" }) } as unknown as Pick<Repository<Workflow>, "findOne">,
      steps: { findOne: async () => null } as never, authority: { ceilingFor: async () => "admin" }, decide: async () => undefined, userName: async () => "Owner",
    });
    const f = await engineRun({ audit: (entry) => { audits.push(entry); } });
    f.engine.setPorts({ events });
    f.answers.set("claude", answeredThenFailed);
    const failed = await f.start(judging({ attempts: 1, delayMs: 1_000 }));
    f.clock.now += 1_000;
    await f.settle();
    await Bun.sleep(5);
    const step = await judgeOf(f, failed);
    expect(JSON.stringify(step.output?.failure)).toContain(UNUSED);
    expect(JSON.stringify(step.output?.previousAttempts)).toContain(UNUSED);
    // Both were written: the command's audit row twice, the step's and the run's notices.
    expect(audits.filter((entry) => entry.action === "workflow.exec")).toHaveLength(2);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify([audits, sent])).not.toContain(UNUSED);
    expect(JSON.stringify(await f.run(failed.id))).not.toContain(UNUSED);

    const day = 24 * 60 * 60_000;
    f.clock.now += 29 * day;
    await f.engine.sweep();
    expect(await f.db.getRepository(WorkflowStep).count({ where: { runId: failed.id, nodeId: "judge" } })).toBe(1);
    f.clock.now += 2 * day;
    await f.engine.sweep();
    expect(await f.db.getRepository(WorkflowStep).count({ where: { runId: failed.id } })).toBe(0);
  });
});
