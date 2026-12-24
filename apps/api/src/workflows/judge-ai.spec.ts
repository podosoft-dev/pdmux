import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { FakeHost } from "./agent-run.fixture";
import { codexTurn, FAILED_429 } from "./codex-judge.fixture";
import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { JUDGE_SEALED } from "./judge";
import { MINUTE, stopOpenFleets } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** `agent.judge` and `agent.run` with `ai`: which AI a step without a session uses, and what a judge does when one gives no answer. */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const OTHER = "99999999-9999-4999-8999-999999999999";
const COST = realJudgeResult.total_cost_usd;
const claude = (over: Json = {}): string => JSON.stringify({ ...realJudgeResult, structured_output: { choice: "easy", reason: "small" }, result: "", ...over });
const CODEX_SAYS = codexTurn('{"choice":"hard","reason":"large"}');
const CHOICES = [{ id: "easy", description: "Small" }, { id: "hard", description: "Large" }];
const HOLD = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } };

const fleet = async (extra: Parameters<typeof aiFleet>[1] = {}): Promise<AiFleet> => {
  const at = await aiFleet(undefined, extra);
  await at.host(A);
  await at.ai("one", { program: "claude", model: "opus", effort: "high", maxConcurrent: 1 });
  await at.ai("two", { program: "codex", model: "gpt-next", effort: "low" });
  await at.list("hard", ["one", "two"]);
  at.f.answers.set("claude", { stdout: claude() });
  at.f.answers.set("sh", { stdout: CODEX_SAYS });
  return at;
};
const saved = async (at: AiFleet, config: Json = {}, more: Json = {}): Promise<string> => (await at.f.service.create(ORG, OWNER, flow(
  [{ id: "judge", type: "agent.judge", config: { hostId: A, prompt: "The issue's text", choices: CHOICES, ai: "hard", ...config }, ...more }, HOLD],
  [["start", "judge"], ["judge", "ask", "easy"], ["judge", "ask", "hard"]],
))).id;
const asked = (at: AiFleet): string[] => at.f.out.filter(({ kind }) => kind === "exec").map(({ what }) => ((what.args as string[]).includes("codex") ? "codex" : String(what.command)));
const judged = async (at: AiFleet, run: string) => at.step(run, "judge");
const attempts = (output: Json | null): unknown[] => ((output?.previousAttempts ?? []) as Json[]).map(({ ai, code, next }) => [ai, code, next]);

describe("[TC-PDAUTO-733] a judge that names its AI", () => {
  it("[TC-PDAUTO-733] asks that one with its model and effort, and says which it was", async () => {
    const at = await fleet();
    const run = await at.start(await saved(at));
    const [call] = at.f.out.filter(({ kind }) => kind === "exec");
    expect(call?.what.command).toBe("claude");
    expect((call?.what.args as string[]).slice(-8)).toEqual(["--model", "opus", "--effort", "high", ...JUDGE_SEALED]);
    expect(await judged(at, run)).toMatchObject({ status: "succeeded", branch: "easy", output: { choice: "easy", costUsd: COST, ai: { name: "one", list: "hard", program: "claude", usage: "unknown" }, aiPassed: [] } });
    expect(await at.slots("ai:")).toEqual([]);
  });

  it("[TC-PDAUTO-733] passes one that is off, resting, used up or not on its host, with the reason", async () => {
    const at = await fleet();
    await at.ai("off", { program: "claude" }, { enabled: false });
    await at.ai("open", { program: "opencode" });
    await at.ai("gem", { program: "gemini" });
    await at.list("all", ["off", "open", "one", "two"]);
    await at.left(at.hosts[0]!, { claude: 2, codex: 50 });
    const run = await at.start(await saved(at, { ai: "all" }));
    expect((await judged(at, run)).output).toMatchObject({ choice: "hard", ai: { name: "two", usage: "known", leftPct: 50 }, aiPassed: [{ name: "off", why: "disabled" }, { name: "open", why: "step-unsupported" }, { name: "one", why: "used-up" }] });
    at.installed.set(A, ["claude"]);
    const none = await judged(at, await at.start(await saved(at, { ai: "hard" })));
    expect(none).toMatchObject({ status: "failed", code: "AI_NONE_LEFT", output: { aiPassed: [{ name: "one", why: "used-up" }, { name: "two", why: "no-host" }] } });
  });

  it("[TC-PDAUTO-733] holds a place while it is asked, and waits for one that is taken", async () => {
    const at = await fleet();
    const held = await at.f.slots.claimAi({ aiId: (await at.ais.records(ORG)).find(({ key }) => key === "one")!.id, max: 1 }, { organizationId: ORG, hostId: A, holderId: OTHER, expiresAt: new Date(at.f.clock.now + 9 * MINUTE) });
    expect(held).toBe(true);
    const run = await at.start(await saved(at));
    expect([(await judged(at, run)).status, (await judged(at, run)).output, asked(at)]).toEqual(["waiting", { aiPassed: [{ name: "one", why: "busy" }] }, []]);
    await at.f.slots.release(OTHER);
    await at.beat(at.hosts[0]!);
    expect((await judged(at, run)).output).toMatchObject({ choice: "easy", ai: { name: "one" } });
  });
});

it("[TC-PDAUTO-733] a judge whose host has no room for a command gives the AI's place back while it stands in line", async () => {
  const at = await fleet();
  for (let n = 0; n < 16; n++) await at.f.slots.claim([{ resource: `host:${A}:exec#${n}`, organizationId: ORG, hostId: A, kind: "flow", holderId: OTHER, expiresAt: new Date(at.f.clock.now + 9 * MINUTE) }]);
  const run = await at.start(await saved(at));
  expect([(await judged(at, run)).status, asked(at), await at.slots("ai:")]).toEqual(["queued", [], []]);
});

describe("[TC-PDAUTO-822] a judge whose AI gives no answer to use", () => {
  it("[TC-PDAUTO-822] asks the next one, keeps what the first cost and lets that one rest", async () => {
    const at = await fleet();
    at.f.answers.set("claude", { exitCode: 1, stdout: claude({ is_error: true, structured_output: undefined, result: "API Error: 529" }) });
    const run = await at.start(await saved(at));
    const step = await judged(at, run);
    expect([asked(at), step.status, step.branch, step.attempt]).toEqual([["claude", "codex"], "succeeded", "hard", 0]);
    expect(step.output).toMatchObject({ choice: "hard", reason: "large", costUsd: null, ai: { name: "two", program: "codex" }, previousAttempts: [{ ai: "one", code: "JUDGE_FAILED", message: "API Error: 529", costUsd: COST, next: true }] });
    const [one] = (await at.ais.list(ORG)).filter(({ key }) => key === "one");
    expect(one?.resting).toMatchObject({ hosts: [{ hostId: A, why: "judge-failed", runId: run }] });
  });

  it("[TC-PDAUTO-822] does so for a wrong answer and one that took too long; only the second lets it rest", async () => {
    for (const [answer, code, rests] of [[{ stdout: claude({ structured_output: { choice: "other", reason: "?" } }) }, "JUDGE_NO_ANSWER", false], [{ exitCode: -1, timedOut: true, code: "EXEC_TIMEOUT" }, "EXEC_TIMEOUT", true]] as const) {
      const at = await fleet();
      at.f.answers.set("claude", answer);
      const step = await judged(at, await at.start(await saved(at)));
      expect([step.branch, attempts(step.output)]).toEqual(["hard", [["one", code, true]]]);
      expect((await at.slots("ai-rest:")).length).toBe(rests ? 1 : 0);
    }
  });

  it("[TC-PDAUTO-822] asks each once, and ends as the last one did", async () => {
    const at = await fleet();
    at.f.answers.set("claude", { stdout: claude({ structured_output: { choice: "other", reason: "?" } }) });
    at.f.answers.set("sh", { exitCode: 1, stdout: FAILED_429 });
    const run = await at.start(await saved(at));
    const step = await judged(at, run);
    expect([asked(at), step.status, step.code, step.output?.ai, attempts(step.output)]).toEqual([["claude", "codex"], "failed", "JUDGE_FAILED", expect.objectContaining({ name: "two" }), [["one", "JUDGE_NO_ANSWER", true]]]);
    expect(await at.slots("ai:")).toEqual([]);
  });

  it("[TC-PDAUTO-822] tried again by its own retry, begins with the first of the list once more", async () => {
    const at = await fleet();
    const wrong = { choice: "other", reason: "?" };
    at.f.answers.set("claude", { stdout: claude({ structured_output: wrong }) });
    at.f.answers.set("sh", { stdout: codexTurn(JSON.stringify(wrong)) });
    const run = await at.start(await saved(at, {}, { retry: { attempts: 1, delayMs: 1_000 } }));
    await at.sweep();
    expect([asked(at), (await judged(at, run)).code]).toEqual([["claude", "codex", "claude", "codex"], "JUDGE_NO_ANSWER"]);
  });

  it("[TC-PDAUTO-822] has one AI give all the answers of a vote, and begins the vote anew with the next", async () => {
    const at = await fleet();
    let times = 0;
    // Two answers that do not agree would need a third, which never comes from this one.
    at.f.answers.set("claude", { get stdout() { return ++times === 3 ? "" : claude({ structured_output: { choice: times === 1 ? "easy" : "hard", reason: "?" } }); } });
    const run = await at.start(await saved(at, { votes: 3, undecided: "easy" }));
    const { output, branch } = await judged(at, run);
    expect([asked(at), branch, (output?.votes as Json[]).map(({ choice }) => choice), output?.ai]).toEqual([["claude", "claude", "claude", "codex", "codex"], "hard", ["hard", "hard"], expect.objectContaining({ name: "two" })]);
    expect((output?.previousAttempts as Json[])).toMatchObject([{ ai: "one", costUsd: 2 * COST, votes: [{ choice: "easy" }, { choice: "hard" }] }]);
  });

  it("[TC-PDAUTO-822] goes on with the AI of the first answer when the list was changed since", async () => {
    const at = await fleet();
    let changed = false;
    at.f.answers.set("claude", { stdout: claude() });
    const records = at.ais.records.bind(at.ais);
    // From the second question on, the list names the other one first.
    at.ais.records = async (organizationId) => (await records(organizationId)).map((one) => (one.kind === "list" && (changed ||= asked(at).length > 0) ? { ...one, spec: { ...one.spec, members: ["two", "one"] } } : one));
    await at.start(await saved(at, { votes: 3, undecided: "easy" }));
    expect([changed, asked(at)]).toEqual([true, ["claude", "claude"]]);
  });

  it("[TC-PDAUTO-822] waits for the next one that is busy, holding nothing, and ends as the first did once that one is off", async () => {
    const at = await fleet();
    at.f.answers.set("claude", { exitCode: 1, stdout: claude({ is_error: true, structured_output: undefined, result: "API Error: 529" }) });
    const two = await at.ai("two", { program: "codex", maxConcurrent: 1 });
    await at.f.slots.claimAi({ aiId: two, max: 1 }, { organizationId: ORG, hostId: A, holderId: OTHER, expiresAt: new Date(at.f.clock.now + 9 * MINUTE) });
    const run = await at.start(await saved(at));
    expect([(await judged(at, run)).status, (await judged(at, run)).output?.aiPassed, await at.slots("ai:")]).toEqual(["waiting", [{ name: "two", why: "busy" }], [`ai:${two}#0`]]);
    await at.ai("two", { program: "codex", maxConcurrent: 1 }, { enabled: false });
    await at.beat(at.hosts[0]!);
    expect(await judged(at, run)).toMatchObject({ status: "failed", code: "JUDGE_FAILED", message: "API Error: 529", output: { aiPassed: [{ name: "two", why: "disabled" }] } });
  });

  it("[TC-PDAUTO-822] never has the issue's text among the arguments", async () => {
    const at = await fleet();
    await at.start(await saved(at, { ai: "two" }));
    const [call] = at.f.out.filter(({ kind }) => kind === "exec");
    expect([asked(at)[0], JSON.stringify(call?.what.args).includes("The issue"), String(call?.what.stdin).startsWith("The issue's text"), String(call?.what.stdin).includes('{"choice":')]).toEqual(["codex", false, true, true]);
  });

  it("[TC-PDAUTO-822] an answer that comes after a server started again is read as that AI's", async () => {
    const at = await fleet();
    at.f.answers.set("sh", { stdout: "" });
    // The server stops between the question and its answer: the row has the command, and nobody waits for it any more.
    const run = await at.start(await saved(at, { ai: "two" }));
    const step = await judged(at, run);
    const steps = at.f.db.getRepository(WorkflowStep);
    const { ai, aiPassed } = step.output!;
    await steps.update({ id: step.id }, { status: "waiting", dispatchId: "77777777-7777-4777-8777-777777777777", code: null, message: null, finishedAt: null, output: { ai, aiPassed } as never, updatedAt: new Date(at.f.clock.now) });
    await at.f.db.getRepository(WorkflowRun).update({ id: run }, { status: "running", finishedAt: null });
    at.restarted();
    expect(await at.f.engine.takeExecResult(A, { commandId: "77777777-7777-4777-8777-777777777777", exitCode: 0, stdout: CODEX_SAYS, stderr: "", truncated: false, timedOut: false, code: null, message: "" } as never)).toBe(true);
    await at.settle();
    expect(await judged(at, run)).toMatchObject({ status: "succeeded", branch: "hard", output: { ai: { name: "two" } } });
  });
});

describe("[TC-PDAUTO-823] a dry run", () => {
  it("[TC-PDAUTO-823] takes no place, lets no AI rest, and says which it chose and why others were passed", async () => {
    const at = await fleet();
    const { id } = (await at.ais.records(ORG)).find(({ key }) => key === "one")!;
    await at.f.slots.claimAi({ aiId: id, max: 1 }, { organizationId: ORG, hostId: A, holderId: OTHER, expiresAt: new Date(at.f.clock.now + 9 * MINUTE) });
    at.f.answers.set("claude", { exitCode: 1, stdout: "" });
    const run = await at.start(await saved(at), { dryRun: true });
    expect((await judged(at, run)).output).toMatchObject({ ai: { name: "two" }, aiPassed: [], previousAttempts: [{ ai: "one", code: "JUDGE_FAILED" }] });
    expect([(await at.slots("ai:")).length, await at.slots("ai-rest:")]).toEqual([1, []]);
  });
});

describe("[TC-PDAUTO-733] a run without a screen that names its AI", () => {
  const work = async (at: AiFleet, config: Json = {}): Promise<string> => (await at.f.service.create(ORG, OWNER, flow(
    [{ id: "work", type: "agent.run", config: { hostId: A, prompt: "Fix it", timeLimitMinutes: 60, ai: "hard", ...config } }, HOLD], [["start", "work"], ["work", "ask"]],
  ))).id;
  const heard = async (at: AiFleet, host: FakeHost): Promise<void> => {
    await at.settle();
    while (host.outbox.length > 0) {
      for (const state of host.outbox.splice(0)) await at.f.engine.agentRuns.take(A, state);
      await at.settle();
    }
  };

  it("[TC-PDAUTO-733] starts it with its model and effort, holds its place until it ends, and keeps which it was", async () => {
    const host = new FakeHost();
    const at = await fleet({ jobs: host.port });
    host.now = () => at.f.clock.now;
    const run = await at.start(await work(at));
    await heard(at, host);
    expect(host.starts.map(({ command, args }) => [command, args.slice(-4)])).toEqual([["claude", ["--model", "opus", "--effort", "high"]]]);
    expect((await at.slots("ai:")).length).toBe(1);
    // Its one place is taken: the next run of the same AI waits, and starts nothing.
    const second = await at.start(await work(at));
    expect([(await at.step(second, "work")).status, (await at.step(second, "work")).output?.aiPassed]).toEqual(["waiting", [{ name: "one", why: "busy" }]]);
    host.end(host.starts[0]!.jobId);
    await heard(at, host);
    expect(await at.step(run, "work")).toMatchObject({ status: "succeeded", output: { ai: { name: "one", model: "opus" }, aiPassed: [] } });
    await at.beat(at.hosts[0]!);
    await heard(at, host);
    expect(host.starts.length).toBe(2);
  });

  it("[TC-PDAUTO-733] passes an AI it cannot run so, and one that fails is not followed by another", async () => {
    const host = new FakeHost();
    const at = await fleet({ jobs: host.port });
    host.now = () => at.f.clock.now;
    await at.list("turned", ["two", "one"]);
    const run = await at.start(await work(at, { ai: "turned" }));
    await heard(at, host);
    host.end(host.starts[0]!.jobId, { exitCode: 1, stdout: "" });
    await heard(at, host);
    expect(await at.step(run, "work")).toMatchObject({ status: "failed", output: { ai: { name: "one" }, aiPassed: [{ name: "two", why: "step-unsupported" }] } });
    expect([host.starts.length, await at.slots("ai:"), await at.slots("ai-rest:")]).toEqual([1, [], []]);
    expect(await at.step(await at.start(await work(at, { ai: "two" })), "work")).toMatchObject({ status: "failed", code: "AI_NONE_LEFT" });
  });

  it("[TC-PDAUTO-823] in a dry run is not started, takes no place and says which it would be", async () => {
    const host = new FakeHost();
    const at = await fleet({ jobs: host.port });
    const run = await at.start(await work(at), { dryRun: true });
    expect((await at.step(run, "work")).output).toMatchObject({ sent: false, wouldSend: { model: "opus", effort: "high" }, ai: { name: "one" }, aiPassed: [] });
    expect([host.starts, await at.slots("ai:")]).toEqual([[], []]);
  });
});
