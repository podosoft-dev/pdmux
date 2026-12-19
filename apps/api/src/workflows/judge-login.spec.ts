import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import type { MuxAsk } from "@pdmux/protocol";

import type { AuditEntry } from "../audit/audit-events";
import { ProductLogger } from "../logging/product-logger";
import { decideArgs, readDecision } from "./ask-decide";
import { deskPublic, deskState } from "./ask-desk";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { judgeArgs, readCliResult, readVerdict } from "./judge";
import { nextAttemptOutput, nextOutput, withLateAnswer, withLateCost } from "./judge-attempts";
import { API_KEY_SOURCES, apiKeyTogether, withAnswer } from "./judge-login";
import { judgeApiKey } from "./run-costs";
import type { StepView } from "./workflows.service";
import type { WorkflowRun } from "./workflow.entity";

/**
 * How the CLI behind an AI's answer was signed in, and the shapes its output comes in. `fixtures/judge-stream.jsonl` is what
 * Claude Code 2.1.352 printed on 2026-12-18 for `-p --output-format stream-json --verbose`, every line with its keys; ids, paths,
 * the account's limits and the names of tools, servers, plugins and skills are put in, and their lists are cut to three.
 */
afterEach(cleanEngineRuns);

const stream = readFileSync(join(__dirname, "fixtures/judge-stream.jsonl"), "utf8");
const events = stream.trim().split("\n").map((line) => JSON.parse(line) as Json);
const answered = { ok: true as const, choice: "yes", reason: String((events.at(-1)?.structured_output as Json).reason), costUsd: 0.00045, durationMs: 1818 };
const printed = (source: unknown, result: Json = {}): string => events.map((event, index) => JSON.stringify(index === 0 ? { ...event, apiKeySource: source } : index === events.length - 1 ? { ...event, ...result } : event)).join("\n");
const choices = [{ id: "yes", description: "Go on" }, { id: "no", description: "Stop" }];
const judging = (config: Json = {}, over: Json = {}): Json => flow([{ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", choices, ...config }, ...over }], [["start", "judge"]]);
const judgeOf = async (f: EngineRun, run: WorkflowRun): Promise<StepView> => (await f.service.getRun(ORG, run.id)).steps.find((step) => step.nodeId === "judge")!;
const keyOf = async (f: EngineRun, run: WorkflowRun) => (await f.service.getRun(ORG, run.id)).judgeApiKey;
const end = { at: new Date(0), code: "X", message: "x" };

/** What the agent makes of an output past its limit: its start and its end, with a line of its own between (`sys/exec.go`). */
function cutByAgent(text: string, limit = 64_000): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= limit) return text;
  const head = Math.floor((limit - 64) / 2);
  const whole = (part: Buffer): string => part.toString("utf8").replace(/^\ufffd+|\ufffd+$/g, "");
  return `${whole(bytes.subarray(0, head))}\n… ${bytes.length - limit + 64} bytes cut …\n${whole(bytes.subarray(bytes.length - (limit - 64 - head)))}`;
}

describe("what the CLI is asked to print, and what is read of it", () => {
  it("[TC-PDAUTO-360] asks for an event a line, the judge of a step and the one of the CLI's questions alike", () => {
    const permission: MuxAsk = { kind: "permission", tool: "Bash", text: "npm test", questions: [], id: "1" };
    for (const args of [judgeArgs(["yes"], undefined), decideArgs(permission, null)]) expect(args.slice(0, 4)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
    const said = { decision: "allow-once", reason: "The tests are the task" };
    expect(readDecision({ exitCode: 0, stdout: printed("apiKeyHelper", { structured_output: said }) }, permission)).toEqual({ ok: true, act: { kind: "allow" }, reason: said.reason, costUsd: 0.00045, durationMs: 1818, apiKeySource: "apiKeyHelper" });
    expect(readDecision({ exitCode: 0, stdout: printed("none", { is_error: true, result: "x" }) }, permission)).toMatchObject({ ok: false, costUsd: 0.00045, apiKeySource: "none" });
    // The flag sentence is for a CLI that refused a flag, and not for one whose model wrote such words.
    expect(readDecision({ exitCode: 1, stdout: printed("none", { is_error: true, result: "unknown option" }) }, permission)).toMatchObject({ message: "The CLI ended in an error (exit code 1)" });
    expect(readDecision({ exitCode: 1, stdout: "", stderr: "error: unknown option '--verbose'" }, permission)).toMatchObject({ message: expect.stringContaining("does not know a flag") });
  });

  it("[TC-PDAUTO-360] reads a real answer, with how it was signed in", () => {
    expect(readVerdict({ exitCode: 0, stdout: stream }, ["yes", "no"])).toEqual({ ...answered, apiKeySource: "none" });
    for (const source of API_KEY_SOURCES) expect(readVerdict({ exitCode: 0, stdout: printed(source) }, ["yes", "no"])).toEqual({ ...answered, apiKeySource: source });
  });

  it("[TC-PDAUTO-360] keeps no word it does not know, and reads the answer all the same", () => {
    for (const source of [undefined, null, "oauth", "", "NONE", 7, { a: 1 }, "/home/somebody/.key"]) expect(readVerdict({ exitCode: 0, stdout: printed(source) }, ["yes", "no"])).toEqual(answered);
  });

  it("[TC-PDAUTO-360] the step keeps it, answered or failed, and nothing else of the CLI's first line goes anywhere", async () => {
    const audits: AuditEntry[] = [];
    const logged: unknown[] = [];
    const levels = ["log", "warn", "error", "debug"] as const;
    const before = levels.map((level) => ProductLogger.prototype[level]);
    for (const level of levels) ProductLogger.prototype[level] = (...words: unknown[]) => void logged.push(words);
    try {
      const f = await engineRun({ audit: (entry: AuditEntry) => void audits.push(entry) });
      f.answers.set("claude", { stdout: stream });
      const run = await f.start(judging());
      expect((await judgeOf(f, run)).output).toEqual({ choice: "yes", reason: answered.reason, costUsd: 0.00045, durationMs: 1818, apiKeySource: "none" });
      f.answers.set("claude", { stdout: printed("ANTHROPIC_API_KEY", { is_error: true, result: "Overloaded" }) });
      const failed = await f.start(judging());
      const step = await judgeOf(f, failed);
      expect(step).toMatchObject({ status: "failed", output: { costUsd: 0.00045, apiKeySource: "ANTHROPIC_API_KEY", failure: { isError: true } } });
      expect(step.output?.verdict).not.toHaveProperty("apiKeySource");
      expect(audits.length).toBeGreaterThan(0);
      const rows = JSON.stringify([await f.steps(run.id).then((all) => [...all.values()]), await f.steps(failed.id).then((all) => [...all.values()]), await f.run(run.id), await f.run(failed.id), audits, logged]);
      for (const word of ["/work/", "plugin-", "server-", "skill-", "tool-1", "00000000-0000-4000-8000-000000000001", "2.1.352"]) expect(rows).not.toContain(word);
    } finally {
      levels.forEach((level, index) => { ProductLogger.prototype[level] = before[index]!; });
    }
  });
});

describe("[TC-PDAUTO-362] the shapes an answer comes in", () => {
  it("[TC-PDAUTO-362] an output the agent cut in the middle still has its answer and its sign-in", async () => {
    const words = { ...events[3], message: { content: [{ type: "text", text: "Thinking 😀 about it. ".repeat(200) }] } };
    const long = [events[0], ...Array.from({ length: 40 }, () => words), events.at(-1)].map((event) => JSON.stringify(event)).join("\n");
    // Each place the cut can fall in an emoji.
    for (const shift of [0, 1, 2, 3]) {
      const cut = cutByAgent(`${long.slice(0, -1)}${" ".repeat(shift)}}\n`);
      expect(cut).toMatch(/\n… \d+ bytes cut …\n/);
      expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(64_000);
      expect(readVerdict({ exitCode: 0, stdout: cut, truncated: true }, ["yes", "no"])).toEqual({ ...answered, apiKeySource: "none" });
    }
    // A failure read from such an output does not say that the cut was why.
    const failed = cutByAgent(long.replace('"is_error":false', '"is_error":true'));
    expect(readVerdict({ exitCode: 1, stdout: failed, truncated: true }, ["yes", "no"])).toMatchObject({ code: "JUDGE_FAILED", failure: { isError: true } });
    expect(readVerdict({ exitCode: 1, stdout: failed, truncated: true }, ["yes", "no"])).not.toMatchObject({ failure: { truncated: true } });
    const f = await engineRun();
    f.answers.set("claude", { stdout: cutByAgent(long), truncated: true });
    expect(await judgeOf(f, await f.start(judging()))).toMatchObject({ status: "succeeded", branch: "yes", output: { apiKeySource: "none" } });
  });

  it("[TC-PDAUTO-362] a result line longer than the end the host keeps is lost, and the failure says that the output was cut", async () => {
    const words = { ...events[3], message: { content: [{ type: "text", text: "Thinking about it. ".repeat(200) }] } };
    const said = (length: number): string => "w".repeat(length);
    const of = (length: number, ...more: Json[]): string => [events[0], ...more, ...Array.from({ length: 12 }, () => words), { ...events.at(-1), permission_denials: [{ tool_input: { content: said(length) } }] }].map((event) => JSON.stringify(event)).join("\n");
    const rest = Buffer.byteLength(JSON.stringify(events.at(-1))) + JSON.stringify([{ tool_input: { content: "" } }]).length - 2;
    // The end the host keeps is 31,968 bytes: a line of that length is whole, one byte more is not.
    expect(readVerdict({ exitCode: 0, stdout: cutByAgent(of(31_968 - rest)), truncated: true }, ["yes", "no"])).toEqual({ ...answered, apiKeySource: "none" });
    const lost = cutByAgent(of(31_968 - rest + 1));
    const cut = { ok: false, code: "JUDGE_NO_ANSWER", message: "The host cut the command's output, so its answer could not be read", costUsd: null, failure: { truncated: true, isError: null } };
    expect(readVerdict({ exitCode: 0, stdout: lost, truncated: true }, ["yes", "no"])).toMatchObject(cut);
    expect(readVerdict({ exitCode: 1, stdout: lost, truncated: true }, ["yes", "no"])).toMatchObject({ code: "JUDGE_FAILED", failure: { truncated: true } });
    // ⚠ A result from before the cut is not the last one, and is not taken for it.
    const earlier = { ...events.at(-1), structured_output: { choice: "no", reason: "Too soon" } };
    expect(readVerdict({ exitCode: 0, stdout: cutByAgent(of(40_000, earlier)), truncated: true }, ["yes", "no"])).toMatchObject({ ...cut, apiKeySource: "none" });
    const f = await engineRun();
    f.answers.set("claude", { stdout: lost, truncated: true });
    expect(await judgeOf(f, await f.start(judging()))).toMatchObject({ status: "failed", code: "JUDGE_NO_ANSWER", message: cut.message, output: { failure: { truncated: true } } });
  });

  it("[TC-PDAUTO-362] the result alone and the events as one array are read as before, from a node that names its own command", () => {
    const alone = { ok: true as const, choice: "yes", reason: realJudgeResult.structured_output.reason, costUsd: 0.0058469, durationMs: 2121 };
    for (const stdout of [JSON.stringify(realJudgeResult), `\n${JSON.stringify(realJudgeResult, null, 2)}\n`]) expect(readVerdict({ exitCode: 0, stdout }, ["yes", "no"])).toEqual(alone);
    expect(readVerdict({ exitCode: 0, stdout: JSON.stringify({ structured_output: { choice: "no", reason: "Mine" } }) }, ["yes", "no"])).toMatchObject({ ok: true, choice: "no", costUsd: null });
    expect(readVerdict({ exitCode: 0, stdout: JSON.stringify(events) }, ["yes", "no"])).toEqual({ ...answered, apiKeySource: "none" });
  });

  it("[TC-PDAUTO-362] the last result counts, and one that stopped before its result gave no answer", () => {
    const first = JSON.stringify({ ...events.at(-1), structured_output: { choice: "no", reason: "Too soon" } });
    expect(readVerdict({ exitCode: 0, stdout: `${JSON.stringify(events[0])}\n${first}\n${JSON.stringify(events.at(-1))}\n` }, ["yes", "no"])).toMatchObject({ choice: "yes" });
    for (const stdout of [JSON.stringify(events[0]), events.slice(0, 4).map((event) => JSON.stringify(event)).join("\n"), "", "no JSON", "[]", "null", "[1, null]"]) {
      expect(readCliResult({ exitCode: 0, stdout })).toMatchObject({ body: null, answer: null, costUsd: null });
      expect(readVerdict({ exitCode: 0, stdout }, ["yes", "no"])).toMatchObject({ ok: false, code: "JUDGE_NO_ANSWER", costUsd: null });
    }
  });
});

describe("what it comes to for a run", () => {
  const judged = (output: Json, over: Json = {}): StepView => ({ nodeType: "agent.judge", carriedFromRunId: null, output, ...over }) as unknown as StepView;
  const by = (apiKeySource?: string): Json => ({ costUsd: 0.1, ...(apiKeySource ? { apiKeySource } : {}) });

  it("[TC-PDAUTO-361] none, key, mixed, and nothing said where one answer is not known", () => {
    expect(judgeApiKey([judged(by("none")), judged(by("none"))])).toBe("none");
    expect(judgeApiKey([judged(by("apiKeyHelper")), judged(by("/login managed key"))])).toBe("key");
    expect(judgeApiKey([judged(by("none")), judged(by("ANTHROPIC_API_KEY"))])).toBe("mixed");
    expect(judgeApiKey([judged(by("none")), judged(by())])).toBeNull();
    expect(judgeApiKey([judged(by("ANTHROPIC_API_KEY")), judged(by())])).toBe("mixed");
    expect(judgeApiKey([judged(by()), judged(by())])).toBeNull();
    expect(judgeApiKey([])).toBeNull();
    // Only answers that cost something, of this run's own judges.
    expect(judgeApiKey([judged(by("none")), judged({ costUsd: null }), judged(by("ANTHROPIC_API_KEY"), { carriedFromRunId: "before" }), judged(by("ANTHROPIC_API_KEY"), { nodeType: "host.exec" })])).toBe("none");
    expect(apiKeyTogether(["key", "key", "mixed"])).toBe("mixed");
  });

  it("[TC-PDAUTO-361] an earlier attempt keeps its own, and so do those that are dropped", async () => {
    const f = await engineRun();
    f.answers.set("claude", { stdout: printed("ANTHROPIC_API_KEY", { is_error: true, result: "Overloaded" }) });
    const run = await f.start(judging({}, { retry: { attempts: 1, delayMs: 1_000 } }));
    expect(await judgeOf(f, run)).toMatchObject({ status: "queued", output: { previousAttempts: [{ costUsd: 0.00045, apiKeySource: "ANTHROPIC_API_KEY" }] } });
    expect(await keyOf(f, run)).toBe("key");
    f.answers.set("claude", { stdout: stream });
    f.clock.now += 1_000;
    await f.settle();
    expect(await judgeOf(f, run)).toMatchObject({ status: "succeeded", output: { apiKeySource: "none", previousAttempts: [{ apiKeySource: "ANTHROPIC_API_KEY" }] } });
    expect(await keyOf(f, run)).toBe("mixed");

    const after = (first: string | undefined, rest: string): Json => {
      let output: Json = {};
      for (let attempt = 0; attempt < 12; attempt++) output = nextAttemptOutput({ ...output, ...by(attempt === 0 ? first : rest) }, end);
      return output;
    };
    expect(after("none", "none")).toMatchObject({ earlierApiKey: "none" });
    expect(judgeApiKey([judged(after("none", "none"))])).toBe("none");
    expect(judgeApiKey([judged(after("apiKeyHelper", "none"))])).toBe("mixed");
    // One nobody knows of was dropped: "none" is not said for it.
    expect(after(undefined, "none")).not.toHaveProperty("earlierApiKey");
    expect(judgeApiKey([judged(after(undefined, "none"))])).toBeNull();
  });

  it("[TC-PDAUTO-361] each answer of a judge that asks several times says its own", async () => {
    const f = await engineRun();
    f.answers.set("claude", { stdout: stream });
    const run = await f.start(judging({ votes: 3, undecided: "no" }));
    const step = await judgeOf(f, run);
    expect(step.output?.votes).toEqual([{ choice: "yes", reason: answered.reason, apiKeySource: "none" }, { choice: "yes", reason: answered.reason, apiKeySource: "none" }]);
    expect(await keyOf(f, run)).toBe("none");
    const vote = (apiKeySource?: string): Json => ({ choice: "yes", reason: "", ...(apiKeySource ? { apiKeySource } : {}) });
    expect(judgeApiKey([judged({ costUsd: 1, votes: [vote("none"), vote("apiKeyHelper")] })])).toBe("mixed");
    expect(judgeApiKey([judged({ costUsd: 1, votes: [vote("none"), vote()] })])).toBeNull();
    // A question still open beside those answered, and one that failed after them.
    expect(judgeApiKey([judged({ costUsd: 1, votes: [vote("none")], verdict: by("apiKeyHelper") })])).toBe("mixed");
    expect(judgeApiKey([judged({ costUsd: 1, votes: [vote("none")], apiKeySource: "apiKeyHelper" })])).toBe("mixed");
    expect(nextAttemptOutput({ costUsd: 1, votes: [vote("none")], verdict: by("apiKeyHelper") }, end).previousAttempts).toMatchObject([{ apiKeySource: "apiKeyHelper", votes: [{ apiKeySource: "none" }] }]);
  });

  it("[TC-PDAUTO-361] an answer that came late says it where its cost goes", () => {
    const waiting = { previousAttempts: [{ code: "EXEC_UNCONFIRMED", costUsd: null, commandId: "late" }] };
    const known = withLateCost(waiting, "late", 0.1, { apiKeySource: "none" });
    expect(known).toEqual({ previousAttempts: [{ code: "EXEC_UNCONFIRMED", costUsd: 0.1, apiKeySource: "none" }] });
    expect(judgeApiKey([judged(withLateCost(known, "gone", 0.1, { apiKeySource: "ANTHROPIC_API_KEY" }))])).toBe("mixed");
    // Two that nobody waits for any more, the second unknown.
    const gone = withLateCost({}, "gone", 0.1, { apiKeySource: "none" });
    expect(gone).toEqual({ earlierCostUsd: 0.1, earlierApiKey: "none" });
    expect(withLateCost(gone, "gone", 0.1)).toEqual({ earlierCostUsd: 0.2 });
  });

  it("[TC-PDAUTO-361] the AI's answers to the CLI's questions are in it, over every attempt of the step", () => {
    const task = (output: Json | null): StepView => judged(output ?? {}, { nodeType: "agent.task" });
    const none = { costUsd: 0.1, apiKeySource: "none" as const };
    const key = { costUsd: 0.1, apiKeySource: "ANTHROPIC_API_KEY" as const };
    const one = withAnswer(deskState(null), none);
    expect(one).toMatchObject({ costUsd: 0.1, judgeApiKey: "none" });
    expect(deskPublic(one)).toEqual({ decisions: [], costUsd: 0.1, judgeApiKey: "none" });
    expect(judgeApiKey([task({ desk: one })])).toBe("none");
    expect(judgeApiKey([task({ desk: one, deskResult: { verdict: key } })])).toBe("mixed");
    const next = nextOutput("agent.task", deskPublic(one), end);
    expect(next).toEqual({ desk: { costUsd: 0.1, judgeApiKey: "none" } });
    expect(deskPublic(withAnswer(deskState(next), key))).toMatchObject({ costUsd: 0.2, judgeApiKey: "mixed" });
    expect(withAnswer(one, { costUsd: 0.1 })).not.toHaveProperty("judgeApiKey");
    // A judge that gave no cost, and rules that answered, say nothing of a key.
    expect(withAnswer(one, { costUsd: null })).toMatchObject({ costUsd: 0.1, judgeApiKey: "none" });
    expect(judgeApiKey([task({ costUsd: 0, decisions: [] }), judged(none)])).toBe("none");
    expect(withLateAnswer(deskPublic(one), 0.1, { apiKeySource: "none" })).toMatchObject({ costUsd: 0.2, judgeApiKey: "none" });
    expect(withLateAnswer({ desk: one }, 0.1, { apiKeySource: "apiKeyHelper" })).toMatchObject({ desk: { judgeApiKey: "mixed" } });
  });
});
