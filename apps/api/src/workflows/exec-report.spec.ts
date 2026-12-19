import { afterEach, describe, expect, it } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { execReportOutput, REPORT_COST_MAX } from "./exec-report";
import realJudgeResult from "./fixtures/judge-result.json";
import { withoutTranscripts } from "./exec-attempts";
import { runForReadKey, runForSharedReader } from "./run-redaction";
import { commandCost } from "./run-costs";
import { judgeCost, runForReader, type RunDetail, type StepView } from "./workflows.service";
import { WorkflowStep, type WorkflowRun } from "./workflow.entity";

/** What a command says of its own AI: what it cost and where its conversation is kept. */
afterEach(cleanEngineRuns);

const PLACE = "/home/somebody/.claude/projects/x/1.jsonl";
const person = { id: "owner", name: "Owner" };
const says = (value: unknown): string => `pdmux-report: ${typeof value === "string" ? value : JSON.stringify(value)}\n`;
const work = (config: Json = { report: true }, over: Json = {}, rest: Json[] = [], edges: Array<[string, string, string?]> = []): Json =>
  flow([{ id: "work", type: "host.exec", config: { hostId: HOST, command: "ask-an-ai", ...config }, ...over }, ...rest], [["start", "work"], ...edges]);
const detail = (f: EngineRun, run: { id: string }): Promise<RunDetail> => f.service.getRun(ORG, run.id);
const viewOf = async (f: EngineRun, run: { id: string }, nodeId = "work"): Promise<StepView> => {
  const step = (await detail(f, run)).steps.find((one) => one.nodeId === nodeId);
  if (!step) throw new Error(`No step ${nodeId}`);
  return step;
};
const again = async (f: EngineRun, run: WorkflowRun): Promise<void> => {
  const now = await f.run(run.id);
  await f.engine.retryStep(now, (await f.steps(run.id)).get("work")!, now.revision, person);
  await f.settle();
};

describe("a command that reports", () => {
  it("[TC-PDAUTO-364] its cost and its conversation are on the step, the last good value of each, also when it failed", async () => {
    const f = await engineRun();
    for (const [exitCode, status] of [[0, "succeeded"], [7, "failed"]] as const) {
      f.answers.set("ask-an-ai", { exitCode, stdout: `thinking\n${says({ costUsd: 0.1, transcriptPath: "/tmp/old.jsonl" })}${says({ costUsd: 0.25 })}more words\r\n${says({ transcriptPath: PLACE }).replace("\n", "\r\n")}${says({ costUsd: "a lot" })}bye` });
      const run = await f.start(work());
      const step = await viewOf(f, run);
      expect(step).toMatchObject({ status, output: { exitCode, costUsd: 0.25, transcriptPath: PLACE, reportProblem: { code: "REPORT_COST_INVALID" } } });
      // Beside the result, where a step's own facts are, and in its output as the command printed it.
      expect(step.output).not.toHaveProperty("result");
      expect(step.output?.stdout).toContain("pdmux-report: ");
      expect(step.output).not.toHaveProperty("previousAttempts");
    }
  });

  it("[TC-PDAUTO-365] says nothing when the author did not ask for it, or said no", async () => {
    const f = await engineRun();
    f.answers.set("ask-an-ai", { stdout: says({ costUsd: 5, transcriptPath: PLACE }) + says("broken") });
    for (const config of [{}, { report: false }]) {
      const run = await f.start(work(config));
      const { output } = await viewOf(f, run);
      for (const key of ["costUsd", "transcriptPath", "reportProblem"]) expect(output).not.toHaveProperty(key);
      expect(await detail(f, run)).toMatchObject({ commandCostUsd: null, judgeCostUsd: null });
    }
  });

  it("[TC-PDAUTO-368] a line that is gone from the stored output counts", async () => {
    const f = await engineRun();
    f.answers.set("ask-an-ai", { stdout: `${says({ costUsd: 0.5 })}${"word \n".repeat(8_000)}` });
    const step = await viewOf(f, await f.start(work()));
    expect(step.output?.stdout).not.toContain("pdmux-report");
    expect(step.output).toMatchObject({ truncated: true, costUsd: 0.5 });
  });
});

describe("[TC-PDAUTO-366] what is not taken", () => {
  const cases: Array<[string, unknown, string]> = [
    ["a negative cost", { costUsd: -0.01 }, "REPORT_COST_INVALID"],
    ["a cost in words", { costUsd: "1.5" }, "REPORT_COST_INVALID"],
    ["no cost", { costUsd: null }, "REPORT_COST_INVALID"],
    ["a cost above the bound", { costUsd: REPORT_COST_MAX + 1 }, "REPORT_COST_INVALID"],
    ["a cost no number holds", '{"costUsd": 1e999}', "REPORT_COST_INVALID"],
    ["a path from where it ran", { transcriptPath: "projects/1.jsonl" }, "REPORT_PATH_INVALID"],
    ["a path from the home folder", { transcriptPath: "~/1.jsonl" }, "REPORT_PATH_INVALID"],
    ["another kind of file", { transcriptPath: "/etc/passwd" }, "REPORT_PATH_INVALID"],
    ["a way up", { transcriptPath: "/home/a/../b/1.jsonl" }, "REPORT_PATH_INVALID"],
    ["a NUL", { transcriptPath: "/home/a\u0000/1.jsonl" }, "REPORT_PATH_INVALID"],
    ["a line break", { transcriptPath: "/home/a\n/1.jsonl" }, "REPORT_PATH_INVALID"],
    ["half an emoji", '{"transcriptPath": "/home/\\ud83d/1.jsonl"}', "REPORT_PATH_INVALID"],
    ["a path that is too long", { transcriptPath: `/${"a".repeat(1_024)}.jsonl` }, "REPORT_PATH_INVALID"],
    ["several paths", { transcriptPath: [PLACE] }, "REPORT_PATH_INVALID"],
    ["broken JSON", '{"costUsd": 1', "REPORT_NOT_JSON"],
    ["a list", [1], "REPORT_NOT_JSON"],
    ["no object", "1.5", "REPORT_NOT_JSON"],
    ["a key nobody knows", { cost: 1 }, "REPORT_KEY_UNKNOWN"],
    ["a line that is too long", { costUsd: 1, transcriptPath: `/${"a".repeat(4_096)}.jsonl` }, "REPORT_LINE_TOO_LONG"],
  ];
  it.each(cases)("[TC-PDAUTO-366] %s: dropped, with why, and the value before it stands", (_name, value, code) => {
    expect(execReportOutput(says(value))).toEqual({ reportProblem: { code, message: expect.stringMatching(/^A (?:pdmux-report line|reported) .{1,120}$/) } } as never);
    expect(execReportOutput(says({ costUsd: 0.5, transcriptPath: PLACE }) + says(value))).toMatchObject({ costUsd: 0.5, transcriptPath: PLACE, reportProblem: { code } });
  });

  it("[TC-PDAUTO-366] a good value beside a bad one is taken, the bounds themselves are good, and no other line is read", () => {
    expect(execReportOutput(says({ costUsd: 1, words: 2 }))).toMatchObject({ costUsd: 1, reportProblem: { code: "REPORT_KEY_UNKNOWN" } });
    for (const costUsd of [0, REPORT_COST_MAX]) expect(execReportOutput(says({ costUsd }))).toEqual({ costUsd });
    const emoji = "/home/😀/1.jsonl";
    expect(execReportOutput(says({ transcriptPath: emoji }))).toEqual({ transcriptPath: emoji });
    for (const line of [` ${says({ costUsd: 1 })}`, `echo ${says({ costUsd: 1 })}`, 'pdmux-report:{"costUsd": 1}\n', 'PDMUX-REPORT: {"costUsd": 1}\n', ""]) expect(execReportOutput(line)).toEqual({});
  });

  it("[TC-PDAUTO-366] the step ends as its exit code says, and repeats nothing of what it refused", async () => {
    const f = await engineRun();
    for (const [exitCode, status] of [[0, "succeeded"], [1, "failed"]] as const) {
      f.answers.set("ask-an-ai", { exitCode, stdout: says({ "IGNORE-ALL": "REFUSED-WORDS" }) });
      const step = await viewOf(f, await f.start(work()));
      expect(step).toMatchObject({ status, output: { reportProblem: { code: "REPORT_KEY_UNKNOWN" } } });
      expect(JSON.stringify(step.output?.reportProblem)).not.toMatch(/IGNORE-ALL|REFUSED-WORDS/);
    }
  });
});

describe("what a run's commands cost", () => {
  const judge = { id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", choices: [{ id: "yes", description: "Go on" }, { id: "no", description: "Stop" }] } };

  it("[TC-PDAUTO-367] every attempt's own, beside what the judges cost and never in it", async () => {
    const f = await engineRun();
    f.answers.set("claude", { stdout: JSON.stringify(realJudgeResult) });
    f.answers.set("ask-an-ai", { exitCode: 75, stdout: says({ costUsd: 0.1, transcriptPath: PLACE }) });
    const run = await f.start(work({ report: true }, { retry: { attempts: 1, delayMs: 1_000 } }, [judge], [["work", "judge"]]));
    expect(await detail(f, run)).toMatchObject({ commandCostUsd: 0.1, judgeCostUsd: null });
    // The second attempt says nothing, the third fails and says so: neither takes away what was said before.
    f.answers.set("ask-an-ai", { exitCode: 75, stdout: "" });
    f.clock.now += 1_000;
    await f.settle();
    expect(await detail(f, run)).toMatchObject({ commandCostUsd: 0.1 });
    f.answers.set("ask-an-ai", { exitCode: 75, stdout: says({ costUsd: 0.2 }) });
    await again(f, run);
    expect(await detail(f, run)).toMatchObject({ commandCostUsd: 0.3 });
    // The person's attempt has the node's own retry after it.
    f.answers.set("ask-an-ai", { stdout: says({ costUsd: 0.03 }) });
    f.clock.now += 1_000;
    await f.settle();
    const after = await detail(f, run);
    expect(after).toMatchObject({ status: "succeeded", commandCostUsd: 0.33, judgeCostUsd: 0.005847 });
    const attempts = (after.steps.find((one) => one.nodeId === "work")?.output?.previousAttempts ?? []) as Json[];
    expect(attempts.map((one) => [one.costUsd, one.transcriptPath])).toEqual([[0.1, PLACE], [undefined, undefined], [0.2, undefined]]);
  });

  it("[TC-PDAUTO-367] attempts that are no longer kept count, and steps the run took over do not", async () => {
    const step = (output: Json, carriedFromRunId: string | null = null, nodeType = "host.exec"): StepView => ({ nodeType, output, carriedFromRunId }) as unknown as StepView;
    const steps = [step({ costUsd: 1, earlierCostUsd: 4, previousAttempts: [{ costUsd: 2 }, {}] }), step({ costUsd: 8 }, "the-run-before"), step({ costUsd: 16 }, null, "agent.judge"), step({ exitCode: 0 })];
    expect(commandCost(steps)).toBe(7);
    expect(judgeCost(steps)).toBe(16);
    expect(commandCost([step({ exitCode: 0 })])).toBeNull();
    expect(commandCost([step({ costUsd: 0 })])).toBe(0);

    // Through a run that continues another: the command's step is there, and its cost is the first run's.
    const f = await engineRun();
    f.answers.set("ask-an-ai", { stdout: says({ costUsd: 0.5 }) });
    f.answers.set("after", { exitCode: 1 });
    const first = await f.start(work({ report: true }, {}, [{ id: "after", type: "host.exec", config: { hostId: HOST, command: "after" } }], [["work", "after"]]));
    expect(await detail(f, first)).toMatchObject({ status: "failed", commandCostUsd: 0.5 });
    const next = await f.service.continueRun(ORG, first.id, OWNER, { nodeId: "after", confirm: true });
    await f.settle();
    const [second] = (await f.runsOf(first.workflowId)).filter((one) => one.id !== first.id);
    expect(next).toBeDefined();
    const continued = await detail(f, second!);
    expect(continued.steps.find((one) => one.nodeId === "work")).toMatchObject({ carriedFromRunId: first.id, output: { costUsd: 0.5 } });
    expect(continued.commandCostUsd).toBeNull();
  });

  it("[TC-PDAUTO-367] what a command reports after a person tried it again goes to the attempt it belongs to", async () => {
    const answer: Array<(result: ExecResult) => void> = [];
    const f = await engineRun({ exec: { run: () => new Promise<ExecResult>((done) => answer.push(done)) } });
    const result = (costUsd: number): ExecResult => ({ commandId: "c", exitCode: 0, stdout: says({ costUsd }), stderr: "", truncated: false, timedOut: false, code: null, message: "" }) as ExecResult;
    f.held = true;
    const run = await f.start(work());
    f.clock.now += 10 * 60_000;
    await f.engine.sweep();
    await f.settle();
    await again(f, run);
    expect(answer).toHaveLength(2);
    answer[0]!(result(0.4));
    for (let tries = 0; tries < 1_000 && (await detail(f, run)).commandCostUsd === null; tries++) await Bun.sleep(2);
    const step = await viewOf(f, run);
    expect(step).toMatchObject({ status: "waiting", output: { previousAttempts: [{ code: "EXEC_UNCONFIRMED", costUsd: 0.4 }] } });
    expect(step.output).not.toHaveProperty("costUsd");
    answer[1]!(result(0.1));
    f.held = false;
    await f.settle();
    expect(await detail(f, run)).toMatchObject({ status: "succeeded", commandCostUsd: 0.5 });
  });

  it("[TC-PDAUTO-367] a cost that comes late is kept while the answer of the next attempt is being written down", async () => {
    const answer: Array<(result: ExecResult) => void> = [];
    const f = await engineRun({ exec: { run: () => new Promise<ExecResult>((done) => answer.push(done)) } });
    const result = (costUsd: number): ExecResult => ({ commandId: "c", exitCode: 0, stdout: says({ costUsd }), stderr: "", truncated: false, timedOut: false, code: null, message: "" }) as ExecResult;
    f.held = true;
    const run = await f.start(work());
    f.clock.now += 10 * 60_000;
    await f.engine.sweep();
    await f.settle();
    await again(f, run);
    expect(answer).toHaveLength(2);
    // The second answer reads the step, the first one's cost lands, and the second answer is written.
    const steps = f.db.getRepository(WorkflowStep);
    const real = steps.findOne.bind(steps);
    const landed = async (): Promise<boolean> => ((await real({ where: { runId: run.id, nodeId: "work" } }))?.output?.previousAttempts as Json[] | undefined)?.[0]?.costUsd === 0.4;
    steps.findOne = async (options) => {
      const row = await real(options);
      steps.findOne = real;
      f.clock.now += 5;
      answer[0]!(result(0.4));
      for (let tries = 0; tries < 1_000 && !(await landed()); tries++) await Bun.sleep(1);
      expect(await landed()).toBe(true);
      f.clock.now += 5;
      return row;
    };
    answer[1]!(result(0.1));
    f.held = false;
    for (let tries = 0; tries < 1_000 && (await viewOf(f, run)).status !== "succeeded"; tries++) {
      await Bun.sleep(1);
      await f.settle();
    }
    expect(await detail(f, run)).toMatchObject({ status: "succeeded", commandCostUsd: 0.5 });
    expect(await viewOf(f, run)).toMatchObject({ output: { exitCode: 0, costUsd: 0.1, previousAttempts: [{ code: "EXEC_UNCONFIRMED", costUsd: 0.4 }] } });
  });

  it("[TC-PDAUTO-370] a read-tier key gets neither sum, and a member through a share gets them without the place", async () => {
    const f = await engineRun();
    f.answers.set("ask-an-ai", { stdout: says({ costUsd: 0.5, transcriptPath: PLACE }) });
    const run = await detail(f, await f.start(work()));
    expect(run).toMatchObject({ commandCostUsd: 0.5 });
    const withheld = runForReadKey({ ...run, judgeCostUsd: 1, judgeApiKey: "key" as const });
    expect(withheld).toMatchObject({ commandCostUsd: null, judgeCostUsd: null, judgeApiKey: null });
    expect(JSON.stringify(withheld)).not.toMatch(/0\.5|jsonl/);
    // The line it was read from is the command's own output, and says the place once more.
    for (const shown of [runForSharedReader(run), runForReader(run, false)]) {
      expect(shown.commandCostUsd).toBe(0.5);
      expect(shown.steps.find((one) => one.nodeId === "work")?.output).toMatchObject({ costUsd: 0.5, stdout: 'pdmux-report: {"costUsd": 0.5} [the rest is withheld]\n' });
      expect(JSON.stringify(shown)).not.toContain("jsonl");
    }
    expect(JSON.stringify(runForReader(run, true))).toContain(PLACE);
  });
});

describe("[TC-PDAUTO-370] the line a command reported with, to a reader who may not have where the conversation is kept", () => {
  const WITHHELD = "[the rest is withheld]";
  const read = (stdout: string, over: Json = {}): string => String(withoutTranscripts({ exitCode: 0, stdout, truncated: false, ...over }).stdout);

  it("[TC-PDAUTO-370] keeps what it cost and nothing else of the line, good or broken", () => {
    const cost = `pdmux-report: {"costUsd": 0.42} ${WITHHELD}`;
    for (const [line, shown] of [
      [`{"costUsd": 0.42, "transcriptPath": "${PLACE}"}`, cost],
      [`{"transcriptPath":"${PLACE}","costUsd":0.42}\r`, cost],
      [`{"transcriptPath": "${PLACE}"}`, `pdmux-report: ${WITHHELD}`],
      // Not taken as a report, and the place is there all the same.
      [`{"costUsd": 0.42, "transcriptPath": "${PLACE}"`, cost],
      [`{"costUsd": 0.42, "path": "${PLACE}"}`, cost],
      [`{"costUsd": "${PLACE}", "costUsd": 0.42}`, cost],
      [`{"costUsd": "${PLACE}"}`, `pdmux-report: ${WITHHELD}`],
      [PLACE, `pdmux-report: ${WITHHELD}`],
      // A number the cut may have shortened is no cost.
      ['{"costUsd": 0.4', `pdmux-report: ${WITHHELD}`],
      ['{"costUsd": 0.42}', 'pdmux-report: {"costUsd": 0.42}'],
    ] as const) {
      const once = read(`before\npdmux-report: ${line}\nafter`);
      expect(once, line).toBe(`before\n${shown}\nafter`);
      expect(read(once), line).toBe(once);
    }
  });

  it("[TC-PDAUTO-370] leaves every other line as the command printed it", () => {
    for (const text of ["", "pdmux-report:", `  pdmux-report: {"transcriptPath": "/a/b.jsonl"}`, `{"log": "/var/log/a.jsonl"}\n}\n`, "done\n"]) expect(read(text)).toBe(text);
    // The first line of a cut output is taken for the end of a report only where it ends as one does.
    for (const text of ["}\n", "half a line\nmore", "x: 1 }\nmore"]) expect(read(text, { truncated: true })).toBe(text);
  });

  it("[TC-PDAUTO-370] a line whose start the kept end of an output has lost, wherever the cut falls", () => {
    for (const line of [`pdmux-report: {"costUsd": 0.42, "transcriptPath": "${PLACE}"}`, `pdmux-report: {"transcriptPath": "${PLACE}", "costUsd": 0.42}`]) {
      for (let at = 1; at < line.length; at++) {
        const rest = line.slice(at);
        const said = `${rest}\nthe last words\n${"y".repeat(2_100)}`;
        const attempt = { exitCode: 1, stdout: said.slice(0, 2_048), stderr: "" };
        const kept = withoutTranscripts({ exitCode: 0, stdout: said, truncated: true, previousAttempts: [attempt] });
        const earlier = (kept.previousAttempts as Json[])[0]!;
        for (const stdout of [String(kept.stdout), String(earlier.stdout)]) {
          expect(stdout, rest).not.toContain(".jsonl");
          expect(stdout, rest).not.toContain("somebody");
          expect(stdout, rest).toContain("\nthe last words\n");
          if (rest.includes('"costUsd"')) expect(stdout, rest).toContain('"costUsd": 0.42');
        }
      }
    }
  });

  it("[TC-PDAUTO-370] a line the host cut in the middle, on both sides of the cut", () => {
    for (const line of [`pdmux-report: {"costUsd": 0.42, "transcriptPath": "${PLACE}"}`, `pdmux-report: {"transcriptPath": "${PLACE}", "costUsd": 0.42}`]) {
      for (let at = 1; at < line.length; at++) {
        const shown = read(`\uac00\n${line.slice(0, at)}\n\u2026 900 bytes cut \u2026\n${line.slice(at)}\nbye`, { truncated: true });
        // What is left before the cut is the start of the line: a piece of `pdmux-report: ` at the least.
        expect(shown, String(at)).not.toMatch(/some|body|claude|\.jsonl/);
        expect(shown, String(at)).toContain("\n\u2026 900 bytes cut \u2026\n");
      }
    }
  });

  it("[TC-PDAUTO-370] also before the step has read the answer, in its first line, and where another step wrote it down", () => {
    const line = says({ costUsd: 0.5, transcriptPath: PLACE });
    const held = withoutTranscripts({ command: "x", result: { stdout: line, truncated: false, firstLine: line.trim() }, costUsd: 0.5, transcriptPath: PLACE });
    expect(JSON.stringify(held)).not.toContain("jsonl");
    expect(held).toMatchObject({ costUsd: 0.5, result: { firstLine: `pdmux-report: {"costUsd": 0.5} ${WITHHELD}` } });
    expect(withoutTranscripts({ message: `It said:\n${line}`, list: [{ text: line }] })).toEqual({
      message: `It said:\npdmux-report: {"costUsd": 0.5} ${WITHHELD}\n`, list: [{ text: `pdmux-report: {"costUsd": 0.5} ${WITHHELD}\n` }],
    });
  });

  it("[TC-PDAUTO-370] in the attempts before it, as they are kept", async () => {
    const f = await engineRun();
    // The kept end of the first attempt begins inside the line.
    f.answers.set("ask-an-ai", { exitCode: 75, stdout: `${says({ costUsd: 0.1, transcriptPath: PLACE })}${"y".repeat(2_048 - 12)}` });
    const run = await f.start(work({ report: true }, { retry: { attempts: 1, delayMs: 1_000 } }));
    f.answers.set("ask-an-ai", { stdout: says({ costUsd: 0.2, transcriptPath: PLACE }) });
    f.clock.now += 1_000;
    await f.settle();
    const own = await detail(f, run);
    expect(JSON.stringify(own)).toContain('1.jsonl\\"}\\nyyy');
    expect(own.steps.find((one) => one.nodeId === "work")?.output?.previousAttempts).toHaveLength(1);
    for (const shown of [runForSharedReader(own), runForReader(own, false)]) {
      expect(JSON.stringify(shown)).not.toContain("jsonl");
      expect(shown).toMatchObject({ commandCostUsd: 0.3 });
    }
  });
});
