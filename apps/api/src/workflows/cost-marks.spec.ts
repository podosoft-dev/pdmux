import { afterEach, describe, expect, it } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";

import { COST_MARK_MS } from "./cost-marks";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { execReportOutput, REPORT_COST_MAX } from "./exec-report";
import { withoutTranscripts } from "./exec-attempts";
import { runForSharedReader } from "./run-redaction";
import { runForReader, type RunDetail } from "./workflows.service";
import { WorkflowCostMark, type WorkflowRun } from "./workflow.entity";

/** A conversation goes on over attempts, steps and runs, and its CLI says what it cost in all: each step counts what is new. */
afterEach(cleanEngineRuns);

const TALK = "3f1c2a90-1111-4111-8111-00000000000a";
const OTHER = "3f1c2a90-1111-4111-8111-00000000000b";
const person = { id: "owner", name: "Owner" };
const says = (value: unknown): string => `pdmux-report: ${typeof value === "string" ? value : JSON.stringify(value)}\n`;
const total = (totalCostUsd: number, conversationId = TALK): string => says({ conversationId, totalCostUsd });
const command = (id: string, over: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, report: true }, ...over });
const detail = (f: EngineRun, run: { id: string }): Promise<RunDetail> => f.service.getRun(ORG, run.id);
const outputOf = async (f: EngineRun, run: { id: string }, nodeId = "work"): Promise<Json> => (await f.steps(run.id)).get(nodeId)?.output ?? {};
const markOf = async (f: EngineRun, conversationId = TALK): Promise<number[]> => (await f.db.getRepository(WorkflowCostMark).find({ where: { conversationId } })).map((mark) => mark.totalCostUsd);
const runAgain = async (f: EngineRun, workflowId: string): Promise<WorkflowRun> => {
  const { id } = await f.service.runManual(ORG, workflowId, OWNER, {});
  await f.settle();
  return f.run(id);
};

describe("the total of a conversation, reported again and again", () => {
  it("[TC-PDAUTO-500] an attempt, another run and a run that continues one add what is new", async () => {
    const f = await engineRun();
    f.answers.set("work", { exitCode: 1, stdout: total(1) });
    f.answers.set("after", { exitCode: 1 });
    const first = await f.start(flow([command("work", { retry: { attempts: 1, delayMs: 1_000 } }), command("after")], [["start", "work"], ["work", "after"]]));
    expect(await detail(f, first)).toMatchObject({ commandCostUsd: 1 });
    f.answers.set("work", { stdout: `${total(1.2)}${total(1.5)}` });
    f.clock.now += 1_000;
    await f.settle();
    // The run cost what the conversation did.
    expect(await detail(f, first)).toMatchObject({ status: "failed", commandCostUsd: 1.5 });
    expect(await outputOf(f, first)).toMatchObject({ costUsd: 0.5, conversationId: TALK, totalCostUsd: 1.5, previousAttempts: [{ costUsd: 1, conversationId: TALK, totalCostUsd: 1 }] });
    expect(await outputOf(f, first)).not.toHaveProperty("reportProblem");

    f.answers.set("work", { stdout: total(2) });
    expect(await detail(f, await runAgain(f, first.workflowId))).toMatchObject({ commandCostUsd: 0.5 });

    f.answers.set("work", { stdout: total(2.25) });
    const next = await f.service.continueRun(ORG, first.id, OWNER, { nodeId: "work", confirm: true });
    await f.settle();
    expect(await detail(f, next)).toMatchObject({ commandCostUsd: 0.25 });
    expect(await markOf(f)).toEqual([2.25]);

    // Another workflow has heard nothing of it yet.
    expect(await detail(f, await f.start(flow([command("work")], [["start", "work"]])))).toMatchObject({ commandCostUsd: 2.25 });
    expect(await markOf(f)).toEqual([2.25, 2.25]);
  });

  it("[TC-PDAUTO-500] a command that waits to be finished adds what each of its calls did", async () => {
    const f = await engineRun();
    f.answers.set("work", { exitCode: 75, stdout: total(1) });
    const run = await f.start(flow([command("work", { retry: { pending: { exitCodes: [75], everySec: 30, limitMinutes: 60 } } })], [["start", "work"]]));
    f.answers.set("work", { exitCode: 75, stdout: total(1.75) });
    f.clock.now += 30_000;
    await f.settle();
    expect(await outputOf(f, run)).toMatchObject({ conversationId: TALK });
    f.answers.set("work", { stdout: total(3) });
    f.clock.now += 30_000;
    await f.settle();
    expect(await detail(f, run)).toMatchObject({ status: "succeeded", commandCostUsd: 3 });
  });

  it("[TC-PDAUTO-500] beside costUsd the total only moves the mark", async () => {
    const f = await engineRun();
    f.answers.set("work", { stdout: says({ costUsd: 0.2, conversationId: TALK, totalCostUsd: 5 }) });
    const run = await f.start(flow([command("work")], [["start", "work"]]));
    expect(await detail(f, run)).toMatchObject({ commandCostUsd: 0.2 });
    f.answers.set("work", { stdout: total(5.5) });
    expect(await detail(f, await runAgain(f, run.workflowId))).toMatchObject({ commandCostUsd: 0.5 });
    // Below the mark nothing is lost: what it cost was said.
    f.answers.set("work", { stdout: says({ costUsd: 0.1, conversationId: TALK, totalCostUsd: 1 }) });
    const last = await runAgain(f, run.workflowId);
    expect(await outputOf(f, last)).toMatchObject({ costUsd: 0.1 });
    expect(await outputOf(f, last)).not.toHaveProperty("reportProblem");
    expect(await markOf(f)).toEqual([5.5]);
  });

  it("[TC-PDAUTO-500] an answer that comes after a person tried the step again adds what is new, and the same one twice adds it once", async () => {
    const answers: Array<{ commandId: string; done: (result: ExecResult) => void }> = [];
    const f = await engineRun({ exec: { run: (_organizationId, _hostId, input) => new Promise<ExecResult>((done) => answers.push({ commandId: input.commandId ?? "", done })) } });
    const result = (index: number, totalCostUsd: number): ExecResult => ({ commandId: answers[index]!.commandId, exitCode: 0, stdout: total(totalCostUsd), stderr: "", truncated: false, timedOut: false, code: null, message: "" }) as ExecResult;
    f.held = true;
    const run = await f.start(flow([command("work")], [["start", "work"]]));
    f.clock.now += 11 * 60_000;
    await f.engine.sweep();
    await f.settle();
    const now = await f.run(run.id);
    await f.engine.retryStep(now, (await f.steps(run.id)).get("work")!, now.revision, person);
    await f.settle();
    expect(answers).toHaveLength(2);
    answers[0]!.done(result(0, 1));
    await Bun.sleep(30);
    expect(await markOf(f)).toEqual([1]);
    // The host sends the second answer twice, the server that asked and one that started since each write it down.
    expect(await f.beside().takeExecResult(HOST, result(1, 1.5))).toBe(true);
    expect(await f.beside().takeExecResult(HOST, result(1, 1.5))).toBe(true);
    await f.settle();
    expect(await detail(f, run)).toMatchObject({ status: "succeeded", commandCostUsd: 1.5 });
    expect(await outputOf(f, run)).toMatchObject({ costUsd: 0.5, previousAttempts: [{ costUsd: 1 }] });
  });

  it("[TC-PDAUTO-500] is remembered for 90 days after the last report of it", async () => {
    const f = await engineRun();
    f.answers.set("work", { stdout: total(1) });
    const run = await f.start(flow([command("work")], [["start", "work"]]));
    f.clock.now += COST_MARK_MS - 60_000;
    f.answers.set("work", { stdout: total(1, OTHER) });
    await runAgain(f, run.workflowId);
    await f.engine.sweep();
    expect([...(await markOf(f)), ...(await markOf(f, OTHER))]).toEqual([1, 1]);
    f.clock.now += 61_000;
    await f.engine.sweep();
    expect([await markOf(f), await markOf(f, OTHER)]).toEqual([[], [1]]);
  });
});

describe("what is taken of a line", () => {
  const cases: Array<[string, unknown, string | null, Json]> = [
    ["an id that is none", { conversationId: "the last one", totalCostUsd: 1 }, "REPORT_CONVERSATION_INVALID", {}],
    ["an id that is a number", { conversationId: 7, totalCostUsd: 1 }, "REPORT_CONVERSATION_INVALID", {}],
    ["a negative total", { conversationId: TALK, totalCostUsd: -1 }, "REPORT_TOTAL_INVALID", { conversationId: TALK }],
    ["a total in words", { conversationId: TALK, totalCostUsd: "1" }, "REPORT_TOTAL_INVALID", { conversationId: TALK }],
    ["a total above the bound", { conversationId: TALK, totalCostUsd: REPORT_COST_MAX + 1 }, "REPORT_TOTAL_INVALID", { conversationId: TALK }],
    ["a total no number holds", `{"conversationId": "${TALK}", "totalCostUsd": 1e999}`, "REPORT_TOTAL_INVALID", { conversationId: TALK }],
    ["a total of nobody's", { totalCostUsd: 1 }, "REPORT_TOTAL_ALONE", {}],
    ["the bounds", { conversationId: TALK, totalCostUsd: REPORT_COST_MAX }, null, { conversationId: TALK, totalCostUsd: REPORT_COST_MAX }],
    ["nothing yet", { conversationId: TALK, totalCostUsd: 0 }, null, { conversationId: TALK, totalCostUsd: 0 }],
    ["capital letters", { conversationId: TALK.toUpperCase(), totalCostUsd: 1 }, null, { conversationId: TALK, totalCostUsd: 1 }],
    ["an id alone", { conversationId: TALK }, null, { conversationId: TALK }],
  ];
  it.each(cases)("[TC-PDAUTO-500] %s", (_name, value, code, taken) => {
    const { reportProblem, ...rest } = execReportOutput(says(value));
    expect(rest).toEqual(taken as typeof rest);
    expect(reportProblem?.code ?? null).toBe(code as typeof code & null);
  });

  it("[TC-PDAUTO-500] a total stays with the conversation its own line names", () => {
    // A later bad line takes nothing away, and one with a total and no id gives it to nobody.
    expect(execReportOutput(total(1) + says({ totalCostUsd: 9 }))).toMatchObject({ conversationId: TALK, totalCostUsd: 1, reportProblem: { code: "REPORT_TOTAL_ALONE" } });
    expect(execReportOutput(total(1) + says({ conversationId: TALK }))).toEqual({ conversationId: TALK, totalCostUsd: 1 });
    expect(execReportOutput(total(1) + total(2, OTHER))).toMatchObject({ conversationId: OTHER, totalCostUsd: 2, reportProblem: { code: "REPORT_CONVERSATION_CHANGED" } });
    const other = execReportOutput(total(1) + says({ conversationId: OTHER }));
    expect(other).toMatchObject({ conversationId: OTHER, reportProblem: { code: "REPORT_CONVERSATION_CHANGED" } });
    expect(other).not.toHaveProperty("totalCostUsd");
  });
});

describe("two steps and one conversation", () => {
  it("[TC-PDAUTO-501] that report at the same moment come to the highest total together", async () => {
    const answers = new Map<string, (result: ExecResult) => void>();
    const f = await engineRun({ exec: { run: (_organizationId, _hostId, input) => new Promise<ExecResult>((done) => answers.set(input.command, done)) } });
    f.held = true;
    const names = ["one", "two"];
    const run = await f.start(flow(names.map((name) => command(name)), names.map((name) => ["start", name])));
    expect(answers.size).toBe(2);
    for (const [index, name] of names.entries()) answers.get(name)?.({ commandId: "c", exitCode: 0, stdout: total([2, 2.5][index]!), stderr: "", truncated: false, timedOut: false, code: null, message: "" } as ExecResult);
    f.held = false;
    await f.settle();
    expect(await detail(f, run)).toMatchObject({ status: "succeeded", commandCostUsd: 2.5 });
    expect(await markOf(f)).toEqual([2.5]);
  });

  it("[TC-PDAUTO-501] a total below the one before counts as nothing, and the step says why", async () => {
    const f = await engineRun();
    f.answers.set("one", { stdout: total(2) });
    f.answers.set("two", { stdout: total(1.5) });
    f.answers.set("three", { stdout: total(2) });
    const run = await f.start(flow([command("one"), command("two"), command("three")], [["start", "one"], ["one", "two"], ["two", "three"]]));
    expect(await detail(f, run)).toMatchObject({ status: "succeeded", commandCostUsd: 2 });
    expect(await outputOf(f, run, "two")).toMatchObject({ costUsd: 0, totalCostUsd: 1.5, reportProblem: { code: "REPORT_TOTAL_BELOW" } });
    // The same total again is no problem: nothing is new.
    expect(await outputOf(f, run, "three")).toMatchObject({ costUsd: 0 });
    expect(await outputOf(f, run, "three")).not.toHaveProperty("reportProblem");
    expect(await markOf(f)).toEqual([2]);
  });
});

describe("who reads which conversation it was", () => {
  const line = `pdmux-report: {"conversationId": "${TALK}", "totalCostUsd": 1.7}`;
  const WITHHELD = "[the rest is withheld]";
  const read = (stdout: string, truncated = true): string => String(withoutTranscripts({ exitCode: 0, stdout, truncated }, "host.exec").stdout);

  it("[TC-PDAUTO-500] not somebody below operate, wherever the kept end of the output begins", () => {
    expect(read(line, false)).toBe(`pdmux-report: {"totalCostUsd": 1.7} ${WITHHELD}`);
    for (const said of [line, `pdmux-report: {"totalCostUsd": 1.7, "conversationId": "${TALK}"}`, `pdmux-report: {"conversationId": "${TALK}", "transcriptPath": "/home/x/1.jsonl", "n": 1}`]) {
      for (let at = 1; at < said.length; at++) {
        const shown = read(`${said.slice(at)}\nlast words`);
        expect(shown, said.slice(at)).not.toMatch(/0000|4111|\.jsonl/);
        expect(shown).toEndWith("\nlast words");
        const cut = read(`first\n${said.slice(0, at)}\n… 900 bytes cut …\n${said.slice(at)}\nbye`);
        expect(cut, String(at)).not.toMatch(/0000|4111|\.jsonl/);
      }
    }
  });

  it("[TC-PDAUTO-500] nor of the step and its earlier attempts", async () => {
    const f = await engineRun();
    f.answers.set("work", { exitCode: 1, stdout: total(1) });
    const run = await f.start(flow([command("work", { retry: { attempts: 1, delayMs: 1_000 } })], [["start", "work"]]));
    f.answers.set("work", { stdout: total(1.7) });
    f.clock.now += 1_000;
    await f.settle();
    const own = await detail(f, run);
    expect(JSON.stringify(own.steps)).toContain(TALK);
    for (const shown of [runForReader(own, false), runForSharedReader(own)]) {
      expect(JSON.stringify(shown.steps)).not.toContain(TALK);
      expect(shown).toMatchObject({ commandCostUsd: 1.7 });
    }
    expect(runForReader(own, true)).toEqual(own);
  });
});
