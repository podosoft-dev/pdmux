import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { render } from "svelte/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { agentRunDoing } from "../src/lib/workflows/agent-run-view";
import RunNow from "../src/lib/workflows/components/run-now.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { saidElsewhere } from "../src/lib/workflows/exec-attempts";
import { jobDoing, stoppedExit } from "../src/lib/workflows/job-view";
import { conversationCostOf } from "../src/lib/workflows/run-costs";
import { continueOffer } from "../src/lib/workflows/run-continue";
import { formatElapsed, stepShownStatus } from "../src/lib/workflows/run-model";
import { formatFlowDateTime } from "../src/lib/workflows/time";
import type { WorkflowStepView } from "../src/lib/workflows/types";

/**
 * What the page says of a job on its host, read from steps the server itself wrote: `fixtures/job-steps.server.ts` runs the engine
 * against the host its own specs use. A shape that changes there fails here.
 */
const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

type Told = { now: number; runStatus: string; step: WorkflowStepView };
const HOST = "build-1";
const languages = [["en", english], ["ko", korean]] as const;
const folder = mkdtempSync(join(tmpdir(), "pdmux-job-steps-"));
let told: Record<string, Told>;
beforeAll(() => {
  const out = join(folder, "steps.json");
  const bun = process.versions.bun ? process.execPath : "bun";
  const ran = spawnSync(bun, ["test", fileURLToPath(new URL("./fixtures/job-steps.server.ts", import.meta.url))], { cwd: fileURLToPath(new URL("../../api", import.meta.url)), env: { ...process.env, JOB_STEPS_OUT: out }, encoding: "utf8" });
  expect(ran.status, ran.stderr).toBe(0);
  told = JSON.parse(readFileSync(out, "utf8")) as Record<string, Told>;
}, 300_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const of = (name: string): Told => {
  const one = told[name];
  if (!one) throw new Error(`The server printed no step "${name}"`);
  return one;
};
const CONFIG = { command: "suite", detached: true, timeLimitMinutes: 120 };
const nodeOf = (step: WorkflowStepView) => ({ id: step.nodeId, type: step.nodeType, name: "Run the suite", config: step.nodeType === "host.exec" ? CONFIG : { prompt: "x", timeLimitMinutes: 60 }, position: { x: 0, y: 0 } }) as never;
const plain = (html: string): string => html.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').trim();

const drawn = (name: string, locale: "en" | "ko" = "en") => shown(of(name).step, name, locale);

function shown(step: WorkflowStepView, name: string, locale: "en" | "ko") {
  page.data = { locale, messages: locale === "en" ? english : korean };
  const { now, runStatus } = of(name);
  const html = render(RunStepDetail, { props: { step, node: nodeOf(step), session: null, now, host: HOST, run: { status: runStatus, finishedAt: null } as never } }).body;
  const above = render(RunNow, { props: { step, node: nodeOf(step), now, host: HOST } }).body;
  const found = (from: string, id: string): string | null => {
    const at = new RegExp(`<(\\w+)[^>]*data-testid="${id}"[^>]*>([\\s\\S]*?)</\\1>`).exec(from);
    return at ? plain(at[2]!) : null;
  };
  const definition = { nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, nodeOf(step)], edges: [], inputs: [] };
  const row = render(RunTimeline, { props: { steps: [step], definition, selected: null, now, onSelect: () => {} } as never }).body;
  return { step, html, text: plain(html), above: plain(above), row: plain(row), one: (id: string) => found(html, id), exit: /data-key="exit"[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] ?? null };
}
const say = (words: string, over: Record<string, string> = {}): string => Object.entries({ host: HOST, ...over }).reduce((text, [key, value]) => text.replace(`{${key}}`, value), words);

describe("a command that runs as a job of its host, as the server writes its step", () => {
  const STATES = [
    ["sent", "sent", "running", "sent"],
    ["running", "working", "running", "working"],
    ["stopping", "stopping", "stopping", "stopping"],
    ["stoppingLate", "stopping", "stopping", "stoppingLate"],
  ] as const;

  it.each(languages)("[TC-PDWEB-537] says what its job does on the host, and its line reads as running or stopping (%s)", (locale, { workflows: { runView, elapsed } }) => {
    for (const [name, doing, status, words] of STATES) {
      const { step, one } = drawn(name, locale);
      expect(jobDoing(step), name).toBe(doing);
      expect(stepShownStatus(step.status, step.nodeType, null, step), name).toBe(status);
      const line = one("workflow-step-command-job");
      const [before] = say(runView.commandJob[words]).split("{");
      expect(line, name).toContain(before);
      expect(line, name).not.toMatch(/\{|undefined|Claude/);
      // One sentence: not also "waiting for the job".
      expect(one("workflow-step-waiting"), name).toBeNull();
    }
    const { now, step } = of("running");
    const since = Date.parse((step.output!.job as { startedAt: string }).startedAt);
    const [passed, limit] = [now - since, 120 * 60_000].map((ms) => formatElapsed(ms, elapsed)) as [string, string];
    expect(now - since).toBeGreaterThan(19 * 60_000);
    expect(drawn("running", locale).one("workflow-step-command-job")).toBe(say(runView.commandJob.working, { passed, limit }));
  });

  it.each(languages)("[TC-PDAUTO-643] in line it says why: the host's places are taken, or an earlier job may still run there (%s)", (locale, { workflows: { runView } }) => {
    for (const [name, why, words] of [["place", "full", "placeFull"], ["held", "earlier", "placeEarlier"]] as const) {
      const { step, one, above, row } = drawn(name, locale);
      expect([step.status, step.waitingFor, step.output?.heldFor, jobDoing(step)], name).toEqual(["queued", "slot", why, null]);
      expect(one("workflow-step-waiting"), name).toBe(say(runView.commandJob[words]));
      // The step at work and the timeline's line say which of the two, in fewer words.
      expect(above, name).toContain(runView.jobLine[why]);
      expect(above, name).not.toContain(runView.waitingFor.slot);
      expect(row, name).toContain(runView.jobLine[why]);
      expect(runView.commandJob[words]).not.toContain("Claude");
    }
    expect(runView.jobLine.full).not.toBe(runView.jobLine.earlier);
  });

  it.each(languages)("[TC-PDAUTO-643] the step of an older server, which does not say which, keeps the sentence that is true of both (%s)", (locale, { workflows: { runView } }) => {
    for (const heldFor of [undefined, "something-newer"]) {
      const { step } = of("place");
      const { one, above, row } = shown({ ...step, output: heldFor === undefined ? null : { heldFor } }, "place", locale);
      expect(one("workflow-step-waiting")).toBe(runView.commandJob.place);
      expect(above).toContain(runView.waitingFor.slot);
      for (const words of Object.values(runView.jobLine)) expect(above + row).not.toContain(words);
    }
  });

  it.each(languages)("[TC-PDAUTO-643] so do the line and the step at work of a Claude without a screen (%s)", (locale, { workflows: { runView } }) => {
    const { step } = of("place");
    const claude = (over: Partial<WorkflowStepView>) => shown({ ...step, nodeType: "agent.run", ...over }, "place", locale);
    expect(claude({ output: null }).row).toContain(runView.jobLine.full);
    const earlier = claude({ status: "waiting", waitingFor: "job", output: { heldFor: "earlier" } });
    expect([earlier.row.includes(runView.jobLine.earlier), earlier.above.includes(runView.jobLine.earlier)]).toEqual([true, true]);
    for (const words of Object.values(runView.jobLine)) expect(claude({ status: "waiting", waitingFor: "job", output: { heldFor: "offline" } }).row).not.toContain(words);
  });

  it("[TC-PDWEB-537] while it is being stopped no step of its run is continued: the server refuses it", () => {
    const definition = { nodes: [{ id: "start", type: "trigger.manual", config: {} }, { id: "suite", type: "host.exec", config: CONFIG }], edges: [{ id: "e", from: "start", to: "suite", when: "success" }], inputs: [] };
    const offered = (name: string) => continueOffer({ status: of(name).runStatus, steps: [of(name).step], inputs: {}, cleanup: { status: "none", deadlineAt: null }, subject: null } as never, definition as never, "suite");
    expect(of("stopping").runStatus).toBe("cancelled");
    expect(offered("stopping")).toEqual({ ok: false, code: "AGENT_RUN_STOPPING" });
    expect(offered("stopped")).not.toMatchObject({ code: "AGENT_RUN_STOPPING" });
  });

  it.each(languages)("[TC-PDWEB-537] a stop that is not confirmed is a sentence, and no time is made up for it (%s)", (locale, { workflows: { runView } }) => {
    for (const name of ["unconfirmed, cancel", "unconfirmed, limit"]) {
      const { step, one, text, above } = drawn(name, locale);
      expect([step.code, step.output?.goneAt], name).toEqual(["EXEC_STOP_UNCONFIRMED", undefined]);
      expect(one("workflow-step-message"), name).toContain(runView.codes.EXEC_STOP_UNCONFIRMED);
      expect(one("workflow-step-command-job"), name).toBeNull();
      expect(above, name).toContain(runView.codes.EXEC_STOP_UNCONFIRMED);
      expect(text, name).not.toContain(step.message!);
    }
    expect(runView.codes.EXEC_STOP_UNCONFIRMED).not.toContain("Claude");
  });

  it.each(languages)("[TC-PDWEB-552] gone after all: it says so with the time, in place of not knowing, and lists no raw value (%s)", (locale, { workflows: { runView } }) => {
    for (const name of ["gone, cancel", "gone, limit"]) {
      const { step, one, html, text, above } = drawn(name, locale);
      const goneAt = step.output!.goneAt as string;
      // ⚠ The status and the code stay as they were: only `goneAt` says that it is over.
      expect([step.code, jobDoing(step)], name).toEqual(["EXEC_STOP_UNCONFIRMED", null]);
      const said = say(runView.commandJob.gone, { time: formatFlowDateTime(goneAt, locale) });
      expect(one("workflow-step-command-job"), name).toBe(said);
      expect(one("workflow-step-message"), name).toBeNull();
      expect(above, name).toContain(said);
      expect(above, name).not.toContain(runView.codes.EXEC_STOP_UNCONFIRMED);
      // Its row says so too, and does not go on saying that nobody knows.
      const row = plain(render(RunTimeline, { props: { steps: [step], definition: null, selected: null, now: of(name).now, onSelect: () => {} } }).body);
      expect(row, name).toContain(say(runView.commandJob.gone, { host: runView.agentRun.theHost, time: formatFlowDateTime(goneAt, locale) }));
      expect(row, name).not.toContain(runView.codes.EXEC_STOP_UNCONFIRMED);
      for (const raw of ["goneAt", goneAt]) expect(text, `${name} ${raw}`).not.toContain(raw);
      expect(html, name).not.toContain("text-status-danger");
    }
    expect(runView.commandJob.gone).not.toContain("Claude");
  });

  it.each(languages)("[TC-PDWEB-552] Claude's is said as before (%s)", (locale, { workflows: { runView } }) => {
    const { step, one } = drawn("claude gone", locale);
    expect(step.code).toBe("JOB_STOP_UNCONFIRMED");
    expect(one("workflow-step-agent-run")).toBe(say(runView.agentRun.gone, { time: formatFlowDateTime(step.output!.goneAt as string, locale) }));
    expect(one("workflow-step-command-job")).toBeNull();
  });

  it.each(languages)("[TC-PDAUTO-384] a pause let go of Claude's job before its host had it: no job is waited for, and the mark is not shown (%s)", (locale, { workflows: { runView } }) => {
    // As the engine leaves the step (`AgentRunJobs.stand`): no job but the mark, and it still waits for one.
    const { step, one, text, above } = drawn("let go of, claude", locale);
    expect([step.status, step.waitingFor, step.output]).toEqual(["waiting", "job", { unsent: true }]);
    expect([agentRunDoing(step), jobDoing(step), stepShownStatus(step.status, step.nodeType, null, step)]).toEqual(["unsent", null, "waiting"]);
    expect(one("workflow-step-agent-run")).toBe(say(runView.agentRun.unsent));
    expect(one("workflow-step-waiting")).toBeNull();
    expect(text).not.toContain("unsent");
    expect(above).not.toContain(runView.waitingFor.job);
    // The run goes on and its host is away: that is what it waits for then, with the mark still on it.
    const away = drawn("let go of and away, claude", locale);
    expect(away.step.output).toMatchObject({ unsent: true, heldFor: "offline" });
    expect(agentRunDoing(away.step)).toBe("offline");
    expect(away.one("workflow-step-agent-run")).toContain(say(runView.agentRun.offline).split("{")[0]);
    expect(away.text).not.toContain("unsent");
  });

  it.each(languages)("[TC-PDWEB-537] a command a pause let go of is back in line: no job is spoken of, and nothing raw is listed (%s)", (locale, { workflows: { runView } }) => {
    const { step, one, text, above } = drawn("let go of, command", locale);
    expect([step.status, step.waitingFor, step.output?.job, step.output?.unsent]).toEqual(["queued", null, undefined, undefined]);
    for (const said of ["workflow-step-command-job", "workflow-step-waiting", "workflow-step-message"]) expect(one(said), said).toBeNull();
    expect(text).not.toMatch(/launchedAt|\d{4}-\d{2}-\d{2}T/);
    expect(above).not.toContain(runView.waitingFor.job);
  });

  it.each(languages)("[TC-PDWEB-537] the exit code of its stop says that it is, and the command's own does not (%s)", (locale, { workflows: { runView } }) => {
    for (const name of ["stopped", "stopped by another"]) {
      const { step, exit, html } = drawn(name, locale);
      expect(step.output?.exitCode, name).toBe(143);
      expect(plain(exit!), name).toContain(`143, ${runView.rows.byStop}`);
      expect(html.slice(html.indexOf('data-key="exit"')), name).not.toMatch(/^[^/]*text-status-danger/);
    }
    const { step } = of("stopped");
    expect(stoppedExit({ ...step, code: "EXIT_NONZERO", status: "failed" }, CONFIG, 143)).toBe(false);
    expect(stoppedExit(step, { ...CONFIG, detached: false }, 143)).toBe(false);
    for (const own of [0, 1]) expect(stoppedExit(step, CONFIG, own)).toBe(false);
    // Stopped itself and not through a shell, a command leaves no code: the -1 that stands for that is not shown, its output is.
    const none = drawn("stopped without a code", locale);
    expect(none.step).toMatchObject({ code: "EXEC_STOPPED", output: { exitCode: -1 } });
    expect(none.exit).toBeNull();
    expect(none.text).toContain("two of nine regions");
    // Past its limit: the limit is the reason, and the code is not followed by a second one.
    const late = drawn("late", locale);
    expect(late.step).toMatchObject({ code: "EXEC_TIMEOUT", output: { timedOut: true } });
    expect(plain(late.exit!)).toContain(runView.rows.overTime);
    expect(plain(late.exit!)).not.toContain(runView.rows.byStop);
  });

  it.each(languages)("[TC-PDWEB-537] a host that could not start it, or cannot at all, is said in words of the step and not of Claude (%s)", (locale, { workflows: { runView } }) => {
    for (const name of ["JOB_START_FAILED", "JOBS_UNSUPPORTED", "offline", "stopped by another"]) {
      const { step, one, text } = drawn(name, locale);
      expect(one("workflow-step-message"), name).toContain((runView.codes as Record<string, string>)[step.code!]);
      expect(text, name).not.toContain("Claude");
    }
    // Nothing ran, so there is no exit code: the server's -1 is the absence of one.
    for (const name of ["JOB_START_FAILED", "JOBS_UNSUPPORTED"]) {
      expect(of(name).step.output?.exitCode, name).toBe(-1);
      expect(drawn(name, locale).exit, name).toBeNull();
    }
    expect(of("JOB_START_FAILED").step.code).toBe("JOB_START_FAILED");
  });
});

describe("what a conversation cost, as the server writes it", () => {
  it.each(languages)("[TC-PDWEB-538] totals that were not taken as they were are sentences, and the values are never raw (%s)", (locale, { workflows: { runView } }) => {
    for (const [name, code] of [["report changed", "REPORT_CONVERSATION_CHANGED"], ["report below", "REPORT_TOTAL_BELOW"]] as const) {
      const { step, one, text } = drawn(name, locale);
      const problem = step.output!.reportProblem as { code: string; message: string };
      expect(problem.code, name).toBe(code);
      expect(one("workflow-step-report-problem"), name).toBe(runView.cost.problems[code]);
      for (const raw of [problem.message, code, "totalCostUsd:", "reportProblem"]) expect(text, `${name} ${raw}`).not.toContain(raw);
      expect(one("workflow-step-conversation"), name).toBe(step.output!.conversationId);
    }
    // The zero is the server's: the command reported no such cost.
    expect(drawn("report below", locale).one("workflow-step-reported-cost")).toBeNull();
    expect(drawn("report changed", locale).one("workflow-step-reported-cost")).not.toBeNull();
    // The conversation cost more than the lower total before this: that is not what it cost in all.
    expect(conversationCostOf(of("report below").step)).toBeNull();
    expect(of("report below").step.output).toMatchObject({ costUsd: 0, totalCostUsd: 0.2 });
  });

  it.each(languages)("[TC-PDWEB-538] a Claude Code that counts from zero: its cost is not known, and no whole is made of it (%s)", (locale, { workflows: { runView } }) => {
    const on = drawn("went on", locale);
    expect(on.step.output).toMatchObject({ costUsd: 0.25, totalCostUsd: 0.75 });
    expect(on.one("workflow-step-conversation-cost")).toContain("0.75");
    const zero = drawn("went on from zero", locale);
    expect((zero.step.output!.reportProblem as { code: string }).code).toBe("REPORT_TOTAL_BELOW");
    expect(zero.one("workflow-step-report-problem")).toBe(runView.agentRun.totalBelow);
    expect(zero.one("workflow-step-conversation-cost")).toBeNull();
    for (const raw of ["REPORT_TOTAL_BELOW", "totalCostUsd"]) expect(zero.text).not.toContain(raw);
  });

  it("[TC-PDWEB-538] what is said in words is no row of the output", () => {
    for (const key of ["goneAt", "conversationId", "totalCostUsd", "costUsd", "transcriptPath", "reportProblem"]) expect(saidElsewhere("host.exec", {}).has(key), key).toBe(true);
    for (const key of ["goneAt", "conversationId", "totalCostUsd", "cwd", "reportProblem"]) expect(saidElsewhere("agent.run", {}).has(key), key).toBe(true);
  });
});
