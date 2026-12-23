import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import ExecAttempts from "../src/lib/workflows/components/exec-attempts.svelte";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import RunCosts from "../src/lib/workflows/components/run-costs.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { execAttempts } from "../src/lib/workflows/exec-attempts";
import { estimateOf, judgeSignIn, reportedOf, reportProblemText } from "../src/lib/workflows/run-costs";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));
const languages = [["en", english], ["ko", korean]] as const;
const speak = (locale: "en" | "ko"): void => {
  page.data = { locale, messages: locale === "en" ? english : korean };
};
const words = (body: string): string => body.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const clock = (time: string): string => `2026-12-18T${time}.000Z`;

function step(nodeType: string, output: Record<string, unknown>, over: Partial<WorkflowStepView> = {}): WorkflowStepView {
  return {
    id: "s1", nodeId: "work", nodeType, status: "succeeded", attempt: 0, branch: null, code: null, message: null, output, hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true,
    createdAt: clock("05:02:10"), firstStartedAt: clock("05:02:10"), startedAt: clock("05:12:35"), finishedAt: clock("05:15:51"), ...over,
  };
}
const detail = (view: WorkflowStepView): string => words(render(RunStepDetail, { props: { step: view, node: null, session: null, now: Date.parse(clock("06:00:00")) } }).body);

/** One attempt as the engine keeps it (`execAttempt`). */
const attempt = (startedAt: string, at: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  startedAt: clock(startedAt), at: clock(at), code: "EXIT_NONZERO", message: "The command exited with 75", exitCode: 75, timedOut: false, durationMs: Date.parse(clock(at)) - Date.parse(clock(startedAt)), stdout: "work left: 9\n", stderr: "", ...over,
});
const TRIED = {
  command: "write-code", argCount: 2, exitCode: 0, stdout: "work left: 0\n", stderr: "", truncated: false, timedOut: false, costUsd: 0.91, transcriptPath: "/home/dev/.claude/projects/shop/7c1e.jsonl", firstStartedAt: clock("05:02:10"),
  previousAttempts: [attempt("05:02:10", "05:06:12", { costUsd: 1.2 }), attempt("05:07:12", "05:09:47", { costUsd: 1.3 }), { startedAt: clock("05:10:47"), at: clock("05:10:48"), code: "HOST_OFFLINE", message: "The agent is not connected" }],
};

describe("the attempts before a command's last one", () => {
  it("[TC-PDAUTO-356] each has its number, its time, how long it took and its exit code", () => {
    const { kept, older } = execAttempts({ nodeType: "host.exec", output: TRIED }, english.workflows.runView, "en");
    expect(older).toBe(0);
    expect(kept.map((one) => [one.number, one.at, one.elapsedMs, one.exitCode])).toEqual([[1, clock("05:02:10"), 242_000, 75], [2, clock("05:07:12"), 155_000, 75], [3, clock("05:10:47"), 1_000, null]]);
    // One whose command never left says why, and has no exit code made up for it.
    expect(kept[2]?.reason?.text).toBe(english.workflows.runView.codes.HOST_OFFLINE);
    expect(kept[2]?.ran).toBe(false);
    for (const [locale, messages] of languages) {
      speak(locale);
      const text = words(render(ExecAttempts, { props: { step: step("host.exec", TRIED, { attempt: 3 }) } }).body);
      expect(text).toContain(messages.workflows.runView.judge.earlier.replace("{count}", "3"));
      expect(text).toContain(`#1 05:02:10 ${messages.workflows.elapsed.minutes.replace("{m}", "4").replace("{s}", "02")} ${messages.workflows.runView.rows.exitCode} 75`);
    }
  });

  it("[TC-PDAUTO-356] those no longer kept are counted, and the numbers go on from them", () => {
    const { kept, older } = execAttempts({ nodeType: "host.exec", output: { ...TRIED, earlierAttempts: 12 } }, english.workflows.runView, "en");
    expect([older, kept[0]?.number, kept[2]?.number]).toEqual([12, 13, 15]);
    expect(execAttempts({ nodeType: "agent.judge", output: TRIED }, english.workflows.runView, "en").kept).toEqual([]);
    expect(execAttempts({ nodeType: "host.exec", output: { previousAttempts: ["x", null, 3] } }, english.workflows.runView, "en").kept).toEqual([]);
  });

  it("[TC-PDAUTO-356] the step's detail has them once, its own output in a box, and no raw row of either", () => {
    speak("ko");
    const body = render(RunStepDetail, { props: { step: step("host.exec", TRIED, { attempt: 3 }), node: null, session: null, now: Date.parse(clock("06:00:00")) } }).body;
    expect(body.match(/data-testid="workflow-exec-attempt-line"/g)).toHaveLength(3);
    expect(body.match(/data-testid="workflow-step-stream"/g)).toHaveLength(1);
    const rows = [...body.matchAll(/<dt [^>]*title="([^"]+)">([^<]*)<\/dt>/g)].map((match) => match.slice(1));
    const names = korean.workflows.runView.outputNames;
    expect(rows).toEqual([["command", names.command], ["argCount", names.argCount]]);
    // A command that never left is no result of -1.
    const unsent = detail(step("host.exec", { command: "x", argCount: 0, exitCode: -1, stdout: "", stderr: "", truncated: false, timedOut: false }, { status: "failed", code: "HOST_OFFLINE", message: "The agent is not connected" }));
    expect(unsent).not.toContain("-1");
    expect(unsent).not.toContain(korean.workflows.runView.rows.exitCode);
  });

  it("[TC-PDAUTO-356] a command the host went silent on has no exit code, no time limit it passed and no empty output", () => {
    // As the engine wrote it when the agent was stopped while the command ran: it gave up the wait itself.
    const silent = { command: "sh", argCount: 2, exitCode: -1, stdout: "", stderr: "", truncated: false, timedOut: true };
    const code = "EXEC_UNCONFIRMED";
    speak("ko");
    const { codes, rows } = korean.workflows.runView;
    const text = detail(step("host.exec", silent, { status: "needs-attention", code, message: "The agent went silent while the command ran" }));
    expect(text).toContain(codes.EXEC_UNCONFIRMED);
    for (const word of [rows.exitCode, rows.overTime, "-1"]) expect(text).not.toContain(word);
    const [attempt] = execAttempts({ nodeType: "host.exec", output: { ...silent, previousAttempts: [{ ...silent, code, message: "The agent went silent while the command ran" }] } }, korean.workflows.runView, "ko").kept;
    expect(attempt).toMatchObject({ ran: false, timedOut: false, reason: { text: codes.EXEC_UNCONFIRMED } });
    // One that did pass its limit says so.
    expect(detail(step("host.exec", silent, { status: "failed", code: "EXEC_TIMEOUT", message: "The command ran past its time limit" }))).toContain(`${rows.exitCode} ${rows.overTime}`);
  });
});

/** The whole sentence with its amount. What the Korean one says is held in `korean-copy.test.ts`. */
const COST_WORDS = { en: "Estimated AI usage $0.31 (at API prices)", ko: korean.workflows.runView.judgeCost.replace("{cost}", "$0.31") } as const;

describe("what the AI of a run is said to have cost", () => {
  it("[TC-PDAUTO-359] is an estimate at API prices on the run, on a step and on an earlier attempt, in both languages", () => {
    for (const locale of ["en", "ko"] as const) {
      speak(locale);
      expect(words(render(RunCosts, { props: { run: { judgeCostUsd: 0.31 } } }).body)).toContain(COST_WORDS[locale]);
      expect(detail(step("agent.judge", { choice: "ready", reason: "", costUsd: 0.31 }))).toContain(COST_WORDS[locale]);
      expect(detail(step("agent.judge", { choice: "ready", costUsd: 0.02, previousAttempts: [{ at: clock("05:03:00"), code: "JUDGE_FAILED", message: "No answer", costUsd: 0.31 }] }))).toContain(COST_WORDS[locale]);
      expect(detail(step("agent.task", { outcome: "done", costUsd: 0.31, judgeApiKey: "none" }))).toContain(COST_WORDS[locale]);
    }
  });

  it("[TC-PDAUTO-359] the old words and any word on billing are not in the catalog", () => {
    expect(JSON.stringify(english.workflows)).not.toMatch(/AI decision cost|not billed|no charge|free of charge/i);
  });

  it("[TC-PDAUTO-361] says without or with an API key only when the CLI said so", () => {
    for (const [locale, messages] of languages) {
      speak(locale);
      const cost = messages.workflows.runView.cost;
      const said = (judgeApiKey: unknown): string => words(render(RunCosts, { props: { run: { judgeCostUsd: 0.31, judgeApiKey: judgeApiKey as null } } }).body);
      expect(said("none")).toContain(cost.noKey);
      expect(said("key")).toContain(cost.key);
      expect(said("mixed")).toContain(cost.mixed);
      for (const unknown of [null, undefined, "oauth"]) for (const word of [cost.noKey, cost.key, cost.mixed]) expect(said(unknown)).not.toContain(word);
    }
  });

  it("[TC-PDAUTO-361] a judge that asked several times is as its answers were, and unknown when one does not say", () => {
    const votes = (...sources: (string | undefined)[]) => ({ choice: "ready", votes: sources.map((apiKeySource) => ({ choice: "ready", apiKeySource })) });
    expect(judgeSignIn({ choice: "ready", apiKeySource: "none" })).toBe("none");
    expect(judgeSignIn({ choice: "ready", apiKeySource: "ANTHROPIC_API_KEY" })).toBe("key");
    expect(judgeSignIn({ choice: "ready" })).toBeNull();
    expect(judgeSignIn(votes("none", "none"))).toBe("none");
    expect(judgeSignIn(votes("none", undefined))).toBeNull();
    expect(judgeSignIn(votes("none", "apiKeyHelper"))).toBe("mixed");
    expect(judgeSignIn(votes("apiKeyHelper", "ANTHROPIC_API_KEY"))).toBe("key");
    speak("ko");
    expect(detail(step("agent.judge", { ...votes("none", "none"), costUsd: 0.31 }))).toContain(korean.workflows.runView.cost.noKey);
  });

  it("[TC-PDAUTO-423] two estimates are named by what they are of, with one bracket each; alone it is the AI's usage", () => {
    for (const [locale, messages] of languages) {
      speak(locale);
      const two = words(render(RunCosts, { props: { run: { judgeCostUsd: 0.31, agentRunCostUsd: 1.42, commandCostUsd: 3.41 } } }).body);
      const { decisions, agentRun } = messages.workflows.runView.cost;
      expect(two).toContain(decisions.replace("{cost}", "$0.31"));
      expect(two).toContain(agentRun.replace("{cost}", "$1.42"));
      expect(decisions.match(/\(/gu)).toHaveLength(1);
      expect(two).not.toContain(") (");
      const one = words(render(RunCosts, { props: { run: { judgeCostUsd: 0.31, agentRunCostUsd: 0 } } }).body);
      expect(one).toContain(COST_WORDS[locale]);
    }
  });

  it("[TC-PDAUTO-370] keeps the judges' estimate and what the commands said apart, and says who said it", () => {
    for (const [locale, messages] of languages) {
      speak(locale);
      const cost = messages.workflows.runView.cost;
      const html = render(RunCosts, { props: { run: { judgeCostUsd: 0.31, judgeApiKey: "none", commandCostUsd: 3.41 } } }).body;
      const both = words(html);
      expect(both).toContain(COST_WORDS[locale]);
      expect(both).toContain(cost.command.replace("{cost}", "$3.41"));
      // What kind of figure it is stands behind the circled i of that line, and the estimate's sign-in on the page.
      expect(html).toContain(`aria-label="${messages.dash.helpFor.replace("{topic}", cost.command.replace("{cost}", "$3.41"))}"`);
      expect(both).not.toContain(cost.commandHint);
      expect(both).not.toContain("$3.72");
      const one = words(render(RunCosts, { props: { run: { judgeCostUsd: null, commandCostUsd: 3.41 } } }).body);
      expect(one).toContain("$3.41");
      expect(one).not.toContain(messages.workflows.runView.judgeCost.split("{cost}")[0] ?? "");
      // Neither given (a read-tier key, an older API): no line at all.
      expect(words(render(RunCosts, { props: { run: { judgeCostUsd: null, commandCostUsd: null } } }).body)).toBe("");
    }
  });

  it("[TC-PDAUTO-370] a command's own figure is the sum of its attempts, with where its conversation is kept", () => {
    expect(reportedOf(step("host.exec", TRIED, { attempt: 3 }))).toEqual({ usd: 3.41, attempts: 4, conversationId: null, transcriptPath: TRIED.transcriptPath, problem: null });
    expect(reportedOf(step("host.exec", { ...TRIED, earlierCostUsd: 10 }, { attempt: 3 }))?.usd).toBeCloseTo(13.41);
    // [TC-PDAUTO-402] An attempt that has not ended has said no cost: it is not among those the sum is of.
    for (const status of ["queued", "running", "waiting"] as const) expect(reportedOf(step("host.exec", TRIED, { attempt: 3, status }))?.attempts, status).toBe(3);
    // A judge's estimate is never a command's word, nor the other way round.
    expect(reportedOf(step("agent.judge", TRIED))).toBeNull();
    expect(estimateOf(step("host.exec", TRIED))).toBeNull();
    expect(estimateOf(step("agent.task", { costUsd: 0 }))).toBeNull();
    speak("ko");
    const text = detail(step("host.exec", TRIED, { attempt: 3 }));
    const { cost } = korean.workflows.runView;
    expect(text).toContain(`${cost.command.replace("{cost}", "$3.41")} ${cost.ofAttempts.replace("{count}", "4")} ${cost.transcript}`);
    expect(text).toContain("projects/shop/7c1e.jsonl");
    expect(detail(step("host.exec", { exitCode: 0, stdout: "", stderr: "", reportProblem: { code: "REPORT_COST_INVALID", message: "x" } }))).toContain(korean.workflows.runView.cost.problems.REPORT_COST_INVALID);
  });

  it.each(languages)("[TC-PDWEB-538] a conversation's total that was not taken as it was is said in a sentence of its own, with what to print instead (%s)", (locale, catalogue) => {
    speak(locale);
    const copy = catalogue.workflows.runView;
    const said = ["REPORT_CONVERSATION_INVALID", "REPORT_TOTAL_INVALID", "REPORT_TOTAL_ALONE", "REPORT_CONVERSATION_CHANGED", "REPORT_TOTAL_BELOW"].map((code) => {
      const text = reportProblemText({ code, message: "English from the server" }, copy as never);
      expect(detail(step("host.exec", { exitCode: 0, stdout: "", stderr: "", reportProblem: { code, message: "English from the server" } })), code).toContain(text);
      return text;
    });
    expect(new Set(said).size).toBe(5);
    for (const one of said) {
      expect(one).toMatch(/[.] \S.*[.]$/u);
      expect(one).toMatch(/conversationId|totalCostUsd/u);
      expect(one).not.toContain("English from the server");
    }
  });

  it.each(languages)("[TC-PDWEB-538] the help and the sentence about an unknown name know all four values (%s)", (_locale, catalogue) => {
    const { fieldRules, runView } = catalogue.workflows;
    for (const name of ["costUsd", "transcriptPath", "conversationId", "totalCostUsd"]) for (const text of [fieldRules.report, runView.cost.problems.REPORT_KEY_UNKNOWN]) expect(text, name).toContain(name);
  });

  it("[TC-PDAUTO-370] the editor's switch says what line to print, and that the command's output is trusted for it", () => {
    const flow = parseWorkflow({
      schema: WORKFLOW_SCHEMA, name: "Ship", inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "work", type: "host.exec", config: { hostId: "11111111-1111-4111-8111-111111111111", command: "write-code" }, position: { x: 0, y: 100 } },
      ],
      edges: [{ id: "e1", from: "start", to: "work", when: "success" }],
    });
    if (!flow.ok) throw new Error(JSON.stringify(flow.issues));
    expect(english.workflows.fieldRules.report).toContain("pdmux trusts this command's output");
    for (const [locale, messages] of languages) {
      speak(locale);
      const props = { editor: new WorkflowEditor(flow.definition), nodeId: "work", hosts: [], editable: true, canManage: true, placement: "side", onDeleteNode: () => undefined, onCancel: () => undefined, onApply: () => undefined } as never;
      const text = words(render(NodePanel, { props }).body).replaceAll("&quot;", '"');
      expect(text).toContain(messages.workflows.fields.report);
      expect(text).toContain('pdmux-report: {"costUsd": 0.42, "transcriptPath": "/home/me/talk.jsonl"}');
      expect(text).toContain(messages.workflows.fieldRules.report);
    }
  });
});
