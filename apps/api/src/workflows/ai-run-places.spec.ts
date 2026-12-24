import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { restAi } from "../automation/ai-rest";
import { codexTurn } from "./codex-judge.fixture";
import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { MINUTE, stopOpenFleets } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";
import { nextAttemptOutput } from "./judge-attempts";
import { askOnOutput } from "./judge-votes";
import { askedBefore, markedNext, restsAi } from "./step-ai";

/** The steps of one run that use AIs beside each other: its places, what it waits for, and a vote or a review that spans several of them. */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";
const COST = realJudgeResult.total_cost_usd;
const says = (choice: string): string => JSON.stringify({ ...realJudgeResult, structured_output: { choice, reason: "so" }, result: "" });
const CHOICES = [{ id: "easy", description: "Small" }, { id: "hard", description: "Large" }];
const HOLD = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } };
const judge = (config: Json): Json => ({ id: "judge", type: "agent.judge", config: { hostId: A, prompt: "The issue's text", choices: CHOICES, ...config } });

const fleet = async (free = 4): Promise<AiFleet> => {
  const at = await aiFleet();
  await at.host(A, free);
  at.f.answers.set("claude", { stdout: says("easy") });
  at.f.answers.set("sh", { stdout: codexTurn('{"choice":"hard","reason":"so"}') });
  return at;
};
/** A run that starts `ai` in a session and then has its judge ask `by`. */
const both = async (at: AiFleet, ai: string, by: string, config: Json = {}): Promise<string> => (await at.f.service.create(ORG, OWNER, flow(
  [{ id: "pick", type: "session.pick", config: { want: "shell", ai } }, { id: "go", type: "agent.start" }, judge({ ai: by, ...config }), HOLD],
  [["start", "pick"], ["pick", "go"], ["go", "judge"], ["judge", "ask", "easy"], ["judge", "ask", "hard"]],
))).id;
const alone = async (at: AiFleet, config: Json): Promise<string> => (await at.f.service.create(ORG, OWNER, flow([judge(config), HOLD], [["start", "judge"], ["judge", "ask", "easy"], ["judge", "ask", "hard"]]))).id;
const said = async (at: AiFleet, run: string, nodeId = "judge"): Promise<unknown[]> => {
  const { status, code, output } = await at.step(run, nodeId);
  return [status, code, (output?.ai as { name: string } | undefined)?.name ?? null, ((output?.aiPassed ?? []) as Array<{ name: string; why: string }>).map(({ name, why }) => `${name} ${why}`)];
};
const asked = (at: AiFleet): string[] => at.f.out.filter(({ kind }) => kind === "exec").map(({ what }) => (String(what.command) === "sh" ? "codex" : "claude"));
const row = async (at: AiFleet, key: string) => (await at.ais.list(ORG)).find((one) => one.key === key)!;

describe("[TC-PDAUTO-828] the places of one run", () => {
  it("[TC-PDAUTO-828] its judge uses the place of its session, which is given back with the last of them, five times over", async () => {
    const at = await fleet();
    const id = await at.ai("one", { program: "claude", maxConcurrent: 1 });
    const workflow = await both(at, "one", "one");
    for (let n = 0; n < 5; n++) {
      const run = await at.start(workflow);
      await at.answered();
      expect(await said(at, run)).toEqual(["succeeded", null, "one", []]);
      expect([(await at.slots("ai:")).length, (await row(at, "one")).inUse]).toEqual([1, 1]);
      // It is the run's alone: another one waits.
      if (n === 0) expect(await at.f.slots.claimAi({ aiId: id, max: 1 }, { organizationId: ORG, hostId: A, holderId: B, runId: B, expiresAt: new Date(at.f.clock.now + MINUTE) })).toBe(false);
      await at.answer(run);
      expect([await at.slots("ai:"), (await row(at, "one")).inUse]).toEqual([[], 0]);
    }
  });

  it("[TC-PDAUTO-828] two runs that each want what the other holds do not wait for each other: one ends and says why, the other goes on", async () => {
    const at = await fleet();
    await at.ai("one", { program: "claude", maxConcurrent: 1 });
    await at.ai("two", { program: "codex", maxConcurrent: 1 });
    const [first, second] = [await at.start(await both(at, "one", "two")), await at.start(await both(at, "two", "one"))];
    await at.answered();
    await at.beat(at.hosts[0]!);
    await at.beat(at.hosts[0]!);
    const ends = [await at.step(first, "judge"), await at.step(second, "judge")];
    expect(ends.map(({ status }) => status).sort()).toEqual(["failed", "succeeded"]);
    const failed = ends.find(({ status }) => status === "failed")!;
    expect([failed.code, failed.message]).toEqual(["AI_NONE_LEFT", expect.stringContaining("wait for an AI this run uses")]);
  });

  it("[TC-PDAUTO-828] a run in such a circle goes on to the next AI of its list, also of a list that waits", async () => {
    const at = await fleet();
    await at.ai("one", { program: "claude", maxConcurrent: 1 });
    await at.ai("two", { program: "codex", maxConcurrent: 1 });
    await at.ai("spare", { program: "claude" });
    await at.list("ones", ["one", "spare"], { whenNone: "wait" });
    const second = await at.start(await both(at, "two", "ones"));
    const first = await at.start(await both(at, "one", "two"));
    // Only the first one's session starts, so that it waits before the other asks.
    const [theirs, mine] = await at.starts();
    await at.dispatches.run({ id: mine!.id });
    await at.dispatches.settle(mine!.hostId, { commandId: mine!.id, code: "ok", message: "", lines: [], activity: { state: "idle" } as never });
    await at.f.engine.noteDispatch((await at.starts()).find(({ id }) => id === mine!.id)!);
    await at.settle();
    expect([theirs!.id === mine!.id, await said(at, first)]).toEqual([false, ["waiting", null, null, ["two busy"]]]);
    await at.answered();
    expect(await said(at, second)).toEqual(["succeeded", null, "spare", ["one held-up"]]);
    expect((await said(at, first))[0]).toBe("waiting");
  });
});

describe("[TC-PDAUTO-821] a review of what was really started", () => {
  it("[TC-PDAUTO-821] differs from the program a start named itself, not from the one its pick chose", async () => {
    const at = await fleet();
    await at.ai("one");
    await at.ai("other", { program: "codex" });
    await at.list("review", ["other", "one"]);
    const review = async (start: Json): Promise<unknown> => {
      const run = await at.start((await at.f.service.create(ORG, OWNER, flow([
        { id: "work", type: "session.pick", config: { want: "shell", ai: "one" } }, { id: "go", type: "agent.start", config: start },
        { id: "pick", type: "session.pick", config: { want: "shell", ai: "review", aiOtherThan: "work" } }, HOLD,
      ], [["start", "work"], ["work", "go"], ["go", "pick"], ["pick", "ask"]]))).id);
      await at.answered();
      const chosen = (await said(at, run, "pick"))[2];
      await at.answer(run);
      return chosen;
    };
    expect([await review({}), await review({ program: "codex" })]).toEqual(["other", "one"]);
  });
});

describe("[TC-PDAUTO-829] an AI that failed a judge", () => {
  const limit = { exitCode: 1, stdout: JSON.stringify({ ...realJudgeResult, is_error: true, structured_output: undefined, result: "API Error: 529" }) };

  it("[TC-PDAUTO-829] rests for judges on however many hosts, and is used in sessions as before", async () => {
    const at = await fleet();
    await at.host(B);
    const id = await at.ai("one", { program: "claude" });
    await at.ai("two", { program: "codex" });
    await at.list("hard", ["one", "two"]);
    at.f.answers.set("claude", limit);
    for (const hostId of [A, B]) expect((await said(at, await at.start(await alone(at, { ai: "one", hostId })))).slice(0, 2)).toEqual(["failed", "JUDGE_FAILED"]);
    expect(await at.slots("ai-rest:")).toEqual([`ai-rest:${id}/${A}/judge-failed`, `ai-rest:${id}/${B}/judge-failed`]);
    expect((await row(at, "one")).resting).toMatchObject({ everywhere: false, hosts: [{ why: "judge-failed" }, { why: "judge-failed" }] });
    expect(await said(at, await at.start(await at.flow("hard")), "pick")).toEqual(["succeeded", null, "one", []]);
    expect(await said(at, await at.start(await alone(at, { ai: "hard" })))).toEqual(["succeeded", null, "two", ["one resting"]]);
  });

  it("[TC-PDAUTO-829] that rests for its sessions already goes on resting for them, and judges leave it alone too", async () => {
    const at = await fleet();
    const id = await at.ai("one", { program: "claude" });
    const rest = (why: "start-failed" | "judge-failed") => restAi(at.f.slots, { aiId: id, organizationId: ORG, hostId: A, runId: B, why }, at.f.clock.now);
    await rest("start-failed");
    await rest("judge-failed");
    expect(await at.slots("ai-rest:")).toEqual([`ai-rest:${id}/${A}/judge-failed`, `ai-rest:${id}/${A}/start-failed`]);
    expect((await row(at, "one")).resting).toMatchObject({ everywhere: false });
    expect([(await said(at, await at.start(await at.flow("one")), "pick"))[1], await at.ais.rested(ORG, "one"), await at.slots("ai-rest:")]).toEqual(["AI_NONE_LEFT", expect.objectContaining({ hosts: 1 }), []]);
    await rest("start-failed");
    expect(await said(at, await at.start(await alone(at, { ai: "one" })))).toEqual(["failed", "AI_NONE_LEFT", null, ["one resting"]]);
  });

  it("[TC-PDAUTO-829] a time limit that the step set short lets none rest", async () => {
    const at = await fleet();
    await at.ai("one", { program: "claude" });
    at.f.answers.set("claude", { exitCode: -1, timedOut: true, code: "EXEC_TIMEOUT" });
    const run = async (config: Json): Promise<number> => {
      expect((await said(at, await at.start(await alone(at, { ai: "one", ...config }))))[1]).toBe("EXEC_TIMEOUT");
      return (await at.slots("ai-rest:")).length;
    };
    expect([await run({ timeoutSec: 30 }), await run({})]).toEqual([0, 1]);
    expect([restsAi("EXEC_TIMEOUT", 119), restsAi("EXEC_TIMEOUT", 120), restsAi("JUDGE_FAILED", 10), restsAi("JUDGE_UNSAFE", undefined)]).toEqual([false, true, true, false]);
  });
});

describe("[TC-PDAUTO-830] a vote whose AI cannot go on", () => {
  const changes: Array<[string, (at: AiFleet, id: string) => Promise<unknown>]> = [
    ["disabled", (at) => at.ai("one", { program: "claude" }, { enabled: false })],
    ["deleted", (at) => at.ais.remove(ORG, "one", "owner", true)],
    ["resting", (at, aiId) => restAi(at.f.slots, { aiId, organizationId: ORG, hostId: A, runId: B, why: "start-failed" }, at.f.clock.now)],
    ["used-up", (at) => at.left(at.hosts[0]!, { claude: 1, codex: 90 })],
  ];
  for (const [why, change] of changes) {
    it(`[TC-PDAUTO-830] (${why}) is begun anew by the next AI, and the first one's answers stay with its attempt`, async () => {
      const at = await fleet();
      const id = await at.ai("one", { program: "claude" });
      await at.ai("two", { program: "codex" });
      await at.list("hard", ["one", "two"]);
      const records = at.ais.records.bind(at.ais);
      let done = false;
      at.ais.records = async (organizationId) => {
        if (!done && asked(at).length === 1) {
          done = true;
          await change(at, id);
        }
        return records(organizationId);
      };
      const run = await at.start(await alone(at, { ai: "hard", votes: 3, undecided: "easy" }));
      await at.beat(at.hosts[0]!);
      const { status, branch, output } = await at.step(run, "judge");
      expect([asked(at), status, branch, (output?.votes as Json[]).map(({ choice }) => choice)]).toEqual([["claude", "codex", "codex"], "succeeded", "hard", ["hard", "hard"]]);
      expect(output).toMatchObject({ ai: { name: "two" }, previousAttempts: [{ ai: "one", code: "AI_NONE_LEFT", costUsd: COST, next: true, votes: [{ choice: "easy" }] }] });
      expect(await at.slots("ai:")).toEqual([]);
    });
  }

  it("[TC-PDAUTO-830] ends with the reason when no other is left", async () => {
    const at = await fleet();
    await at.ai("one", { program: "claude" });
    const records = at.ais.records.bind(at.ais);
    at.ais.records = async (organizationId) => (await records(organizationId)).map((one) => (asked(at).length > 0 ? { ...one, enabled: false } : one));
    const step = await at.step(await at.start(await alone(at, { ai: "one", votes: 3, undecided: "easy" })), "judge");
    expect(step).toMatchObject({ status: "failed", code: "AI_NONE_LEFT", output: { previousAttempts: [{ ai: "one", votes: [{ choice: "easy" }] }] } });
    expect(step.message).toContain("one: switched off");
  });

  it("[TC-PDAUTO-830] a question that never reached the host is asked of the same AI again, with the answers there are", () => {
    const output = { ai: { id: "1", name: "one", program: "claude" }, aiPassed: [], votes: [{ choice: "easy", reason: "so" }], costUsd: COST };
    expect(askOnOutput(output, { at: new Date(0), code: "HOST_OFFLINE", message: "away" })).toMatchObject({ ai: { name: "one" }, votes: [{ choice: "easy" }] });
  });

  it("[TC-PDAUTO-822] an attempt that never reached its host does not have an AI asked twice", () => {
    const end = (code: string) => ({ at: new Date(0), code, message: "" });
    const asks = (name: string, before: Json = {}) => ({ ...before, ai: { id: name, name, program: "claude" } });
    const next = markedNext(nextAttemptOutput(asks("one"), end("JUDGE_FAILED")));
    expect([...askedBefore(nextAttemptOutput(asks("two", next), end("HOST_OFFLINE")))]).toEqual(["one"]);
    expect([...askedBefore(nextAttemptOutput(asks("two", next), end("JUDGE_FAILED")))]).toEqual([]);
  });
});
