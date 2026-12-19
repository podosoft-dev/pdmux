import { WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { createRawSnippet } from "svelte";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunNow from "../src/lib/workflows/components/run-now.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { editableNodes, recoverableStep } from "../src/lib/workflows/run-changes";
import { stepElapsedMs } from "../src/lib/workflows/run-model";
import { attemptsMade, lastAttempt, linesBack, newestRow, openingRow, pressRow, rowStart, stepOffer, stepsNow } from "../src/lib/workflows/run-rows";
import { formatFlowClock } from "../src/lib/workflows/time";
import type { WorkflowRunDetail, WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));
const languages = [["en", english], ["ko", korean]] as const;
const speak = (locale: "en" | "ko"): void => {
  page.data = { locale, messages: locale === "en" ? english : korean };
};

const HOST = "11111111-1111-4111-8111-111111111111";
const clock = (time: string): string => `2026-12-18T${time}.000Z`;
const NOW = Date.parse(clock("05:30:00"));

/** A command step as the API gives it: `attempt` counts the tries after the first. */
function step(id: string, nodeId: string, over: Partial<WorkflowStepView> = {}): WorkflowStepView {
  return {
    id, nodeId, nodeType: "host.exec", status: "succeeded", attempt: 0, branch: null, code: null, message: null, output: null, hostId: HOST, waitingFor: null, deadlineAt: null, decision: null,
    started: true, pass: 0, createdAt: clock("05:00:00"), firstStartedAt: clock("05:00:00"), startedAt: clock("05:00:00"), finishedAt: clock("05:00:10"), ...over,
  };
}
const printed = (stdout: string, exitCode = 0, over: Record<string, unknown> = {}): Record<string, unknown> => ({ command: "pnpm", argCount: 1, exitCode, stdout, stderr: "", truncated: false, timedOut: false, ...over });

const FLOW = {
  schema: WORKFLOW_SCHEMA, name: "Ship", inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "tries", type: "repeat", name: "Until it passes", config: { max: 3 }, position: { x: 0, y: 100 } },
    { id: "check", type: "host.exec", group: "tries", name: "Check", config: { hostId: HOST, command: "pnpm", args: ["check"] }, position: { x: 0, y: 200 } },
    { id: "ship", type: "host.exec", name: "Ship it", config: { hostId: HOST, command: "pnpm", args: ["ship"] }, position: { x: 0, y: 300 } },
    { id: "tell", type: "host.exec", name: "Tell them", config: { hostId: HOST, command: "pnpm", args: ["tell"] }, position: { x: 0, y: 400 } },
  ],
  edges: [["start", "tries", "success"], ["check", "tries", "failure"], ["tries", "ship", "done"], ["ship", "tell", "success"]].map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
} as unknown as WorkflowDefinition;

const run = (status: string, steps: WorkflowStepView[], over: Partial<WorkflowRunDetail> = {}): WorkflowRunDetail => ({ id: "run-1", workflowId: "w1", status, revision: 7, steps, changes: [], subject: null, cleanup: null, ...over }) as unknown as WorkflowRunDetail;

const start = step("s-start", "start", { nodeType: "trigger.manual", hostId: null });
const first = step("s-check-1", "check", { pass: 1, status: "failed", code: "EXIT_NONZERO", message: "The command exited with 3", output: printed("first pass said this", 3, { stderr: "first pass went wrong" }) });
const second = step("s-check-2", "check", { pass: 2, createdAt: clock("05:02:00"), output: printed("second pass said this") });
const group = step("s-tries", "tries", { nodeType: "repeat", hostId: null, branch: "done", output: { pass: 2, max: 3 } });
const stopped = step("s-ship", "ship", { status: "failed", code: "EXIT_NONZERO", message: "The command exited with 1", createdAt: clock("05:03:00"), output: printed("", 1) });
const failed = run("failed", [start, group, first, second, stopped]);

const line = (props: Record<string, unknown>): string => render(RunTimeline, { props: { steps: failed.steps, definition: FLOW, selected: null, now: NOW, onSelect: () => undefined, ...props } }).body.replace(/<!--[\s\S]*?-->/g, "");
const detailSnippet = createRawSnippet((of: () => WorkflowStepView) => ({ render: () => `<p data-of="${of().id}">the detail</p>` }));
const drawn = (view: WorkflowStepView, over: Record<string, unknown> = {}): string => render(RunStepDetail, { props: { step: view, node: null, session: null, now: NOW, ...over } }).body.replace(/<!--[\s\S]*?-->/g, "");
const took = (minutes: string, seconds: string): string => korean.workflows.elapsed.minutes.replace("{m}", minutes).replace("{s}", seconds);
const words = (body: string): string => body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

describe("which line of a run's timeline is open", () => {
  it("[TC-PDAUTO-344] opens the pressed line alone, and closes it on a second press", () => {
    expect(pressRow(null, "a")).toBe("a");
    expect(pressRow("a", "a")).toBeNull();
    expect(pressRow("a", "b")).toBe("b");
    speak("en");
    const body = line({ open: "s-check-1", detail: detailSnippet });
    expect(body.match(/aria-expanded="true"/g)).toHaveLength(1);
    expect(body.match(/data-of="/g)).toHaveLength(1);
    // In the same item as its line, right after it.
    const item = body.slice(body.indexOf('data-testid="workflow-timeline-open"'), body.indexOf("</li>", body.indexOf('data-testid="workflow-timeline-open"')));
    expect(item).toContain('data-step-id="s-check-1"');
    expect(item).toContain('data-of="s-check-1"');
    expect(line({ open: null, detail: detailSnippet })).not.toContain("data-of=");
  });

  it("[TC-PDAUTO-345] a pass of a repeat group opens with its own state, output and error, not the last pass's", () => {
    speak("en");
    const body = line({ open: "s-check-1", detail: detailSnippet });
    // Both passes are lines of the one node; only the pressed pass is open.
    expect(body.match(/data-node-id="check"/g)).toHaveLength(2);
    expect(body).toContain('data-of="s-check-1"');
    const text = words(drawn(first));
    expect(text).toContain("first pass said this");
    expect(text).toContain("first pass went wrong");
    expect(text).toContain("Exit code 3");
    expect(text).not.toContain("second pass");
    expect(newestRow(failed.steps, "check")?.id).toBe("s-check-2");
  });

  it("[TC-PDAUTO-389] a failed or handed-over run opens on the step that stopped it, any other with nothing open", () => {
    expect(openingRow(failed)).toBe("s-ship");
    expect(openingRow(run("succeeded", [start, second]))).toBeNull();
    expect(openingRow(run("cancelled", [start, second]))).toBeNull();
    for (const status of ["running", "paused", "needs-attention", "queued"]) expect(openingRow(run(status, [start, { ...stopped, status: "needs-attention" }])), status).toBeNull();
    // Not the clean-up that ran after it.
    expect(openingRow(run("failed", [start, stopped, step("s-clean", "tell", { status: "failed", cleanup: true, createdAt: clock("05:09:00") })]))).toBe("s-ship");
  });

  it("[TC-PDAUTO-348] an open line stays drawn however many newer ones a live run adds", () => {
    const many = Array.from({ length: 130 }, (_, index) => step(`s-${index}`, "check", { pass: index + 1, createdAt: new Date(Date.parse(clock("05:00:00")) + index * 1000).toISOString() }));
    speak("en");
    expect(line({ steps: many, detail: detailSnippet })).not.toContain('data-step-id="s-0"');
    expect(linesBack(many, [], "s-0")).toBe(130);
    expect(linesBack(many, [], "s-129")).toBe(1);
    expect(linesBack(many, [], null)).toBe(0);
    expect(linesBack(many, [], "gone")).toBe(0);
    expect(line({ steps: many, open: "s-0", detail: detailSnippet, limit: linesBack(many, [], "s-0") })).toContain('data-of="s-0"');
  });

  it("[TC-PDAUTO-350] a line is a button that says whether it is open and what it opens", () => {
    speak("ko");
    const body = line({ open: "s-ship", detail: detailSnippet });
    const buttons = [...body.matchAll(/<button[^>]*data-testid="workflow-timeline-entry"[^>]*>/g)].map((match) => match[0]);
    expect(buttons).toHaveLength(5);
    expect(buttons.filter((button) => button.includes('aria-expanded="false"'))).toHaveLength(4);
    const open = buttons.find((button) => button.includes('aria-expanded="true"'));
    const controls = /aria-controls="([^"]+)"/.exec(open ?? "")?.[1];
    expect(body).toContain(`id="${controls}" role="region" aria-label="${korean.workflows.runView.rows.detail.replace("{step}", "Ship it")}"`);
  });
});

describe("what goes on now, above the timeline", () => {
  const live = (over: Partial<WorkflowStepView> = {}): WorkflowStepView => step("s-now", "check", { status: "running", pass: 2, finishedAt: null, waitingFor: "exec", createdAt: clock("05:20:00"), firstStartedAt: clock("05:20:00"), startedAt: clock("05:29:00"), ...over });
  const groupNow = { ...group, status: "running" as const, finishedAt: null };

  it("[TC-PDAUTO-346] is the step under way, not the group around it, and none when nothing goes on", () => {
    expect(stepsNow(run("running", [start, groupNow, first, live()]), FLOW).map((one) => one.id)).toEqual(["s-now"]);
    // Between two passes the group itself is what goes on.
    expect(stepsNow(run("running", [start, groupNow, first]), FLOW).map((one) => one.id)).toEqual(["s-tries"]);
    const stuck = { ...stopped, status: "needs-attention" as const };
    expect(stepsNow(run("needs-attention", [start, live(), stuck]), FLOW).map((one) => one.id)).toEqual(["s-ship", "s-now"]);
    for (const status of ["succeeded", "failed", "cancelled", "handed-over"]) expect(stepsNow(run(status, [start, second, stopped]), FLOW), status).toEqual([]);
    // A clean-up runs after the end; what else an ended run left half-way does not.
    const cleaning = step("s-clean", "tell", { status: "running", finishedAt: null, cleanup: true });
    expect(stepsNow(run("failed", [start, live(), cleaning], { cleanup: { status: "running" } } as Partial<WorkflowRunDetail>), FLOW).map((one) => one.id)).toEqual(["s-clean"]);
  });

  it("[TC-PDAUTO-346] says its name, since when, where and what it waits for, or what went wrong", () => {
    speak("ko");
    const card = words(render(RunNow, { props: { step: live(), node: FLOW.nodes.find((node) => node.id === "check") ?? null, now: NOW, host: "build-01" } }).body.replace(/<!--[\s\S]*?-->/g, ""));
    expect(card).toContain("Check");
    expect(card).toContain(korean.workflows.runView.rows.startedAt.replace("{time}", "05:20:00"));
    expect(card).toContain("build-01");
    expect(card).toContain(korean.workflows.runView.waitingFor.exec);
    const stuck = render(RunNow, { props: { step: { ...stopped, status: "needs-attention" }, node: null, now: NOW, host: "build-01" } }).body;
    expect(stuck).toContain(korean.workflows.runView.codes.EXIT_NONZERO);
    expect(stuck).toContain("text-status-danger");
    expect(stuck).not.toContain("workflow-run-now-facts");
  });

  it("[TC-PDAUTO-393] says how the attempt before went only until the next one is under way", () => {
    speak("en");
    const card = (over: Partial<WorkflowStepView>): string =>
      words(render(RunNow, { props: { step: live({ attempt: 1, code: "EXIT_NONZERO", message: "The command exited with 75", ...over }), node: null, now: NOW } }).body.replace(/<!--[\s\S]*?-->/g, ""));
    const went = english.workflows.runView.codes.EXIT_NONZERO;
    for (const status of ["running", "waiting"] as const) expect(card({ status }), status).not.toContain(went);
    // Taken up, and in line for a free place on its host.
    expect(card({ status: "queued", waitingFor: "slot" })).not.toContain(went);
    expect(card({ status: "queued", waitingFor: null, startedAt: null })).toContain(went);
    expect(card({ status: "needs-attention" })).toContain(went);
  });

  it("[TC-PDAUTO-402] counts the attempts that were made, not the one that waits for its turn, and opens no step twice", () => {
    expect([0, 1, 3].map((attempt) => attemptsMade({ attempt, status: "queued" }))).toEqual([1, 1, 3]);
    speak("ko");
    const tries = (count: number): string => korean.workflows.runView.attempts.replace("{count}", String(count));
    const waits = live({ attempt: 2, status: "queued", waitingFor: null, startedAt: null, code: "EXIT_NONZERO", message: "The command exited with 75", output: {} });
    expect(words(line({ steps: [waits], open: null }))).toContain(tries(2));
    expect(words(line({ steps: [{ ...waits, status: "waiting", startedAt: clock("05:29:00") }], open: null }))).toContain(tries(3));
    const said = korean.workflows.runView.codes.EXIT_NONZERO;
    const open = words(drawn(waits));
    expect(open).toContain(said.split(". ")[0]);
    expect(open).not.toContain(said.split(". ")[1]);
  });

  it("[TC-PDAUTO-403] says a command or a judgement runs while it does, and that it waits only in line", () => {
    speak("ko");
    const chips = (body: string): string[] => [...body.matchAll(/data-testid="workflow-step-status" data-status="([^"]+)"/g)].map((match) => match[1] ?? "");
    const row = (one: WorkflowStepView): string[] => chips(line({ steps: [one], open: null }));
    const top = (one: WorkflowStepView): string[] => chips(render(RunNow, { props: { step: one, node: null, now: NOW } }).body);
    for (const nodeType of ["host.exec", "agent.judge"]) {
      const one = live({ nodeType, status: "waiting", output: {} });
      for (const shown of [row(one), top(one)]) expect(shown, nodeType).toEqual(["running"]);
      for (const shown of [row({ ...one, status: "queued", waitingFor: "slot" }), top({ ...one, status: "queued", waitingFor: "slot" })]) expect(shown, nodeType).toEqual(["queued"]);
    }
    expect(row(live({ nodeType: "approval", status: "waiting", waitingFor: "approval" }))).toEqual(["waiting"]);
  });

  it("[TC-PDAUTO-403] gives every value of an open step whole", () => {
    speak("ko");
    // The length that was cut on a phone: a longer value has a box of its own.
    const reason = "2 + 2 = 4 is a basic arithmetic fact, so the answer is yes.";
    const body = drawn(step("s-judge", "check", { nodeType: "agent.judge", status: "succeeded", output: { choice: "ready", reason } }));
    const value = body.slice(body.lastIndexOf("<dd", body.indexOf(reason)), body.indexOf(reason));
    expect(value).toContain("wrap-anywhere");
    expect(value).not.toContain("truncate");
  });

  it("[TC-PDAUTO-393] nor do its line and its open step, where the attempt before has a place of its own", () => {
    speak("en");
    // The open step leaves out the sentence that says to open it.
    const went = english.workflows.runView.codes.EXIT_NONZERO.split(". ")[0] ?? "";
    const of = (over: Partial<WorkflowStepView>): WorkflowStepView => live({ attempt: 1, code: "EXIT_NONZERO", message: "The command exited with 75", output: {}, ...over });
    const places = [(one: WorkflowStepView) => words(line({ steps: [one], open: null })), (one: WorkflowStepView) => words(drawn(one))];
    for (const said of places) {
      for (const status of ["running", "waiting"] as const) expect(said(of({ status })), status).not.toContain(went);
      expect(said(of({ status: "queued", waitingFor: null, startedAt: null }))).toContain(went);
      expect(said(of({ status: "failed", waitingFor: null, finishedAt: clock("05:29:30") }))).toContain(went);
    }
  });
});

describe("what can be done about a step, and where", () => {
  const offers = (of: WorkflowRunDetail, at: { nodeId: string; stepId: string | null }, mayChange = true) =>
    stepOffer(of, FLOW, { mayChange, editable: mayChange ? editableNodes(of, FLOW, of.steps) : new Set(), recoverable: mayChange ? recoverableStep(of, FLOW, of.steps) : null }, at, { titleOf: (id) => id, copy: english.workflows });

  it("[TC-PDAUTO-349] the step that stopped the run is tried again, skipped or continued from in its own line", () => {
    expect(offers(failed, { nodeId: "ship", stepId: "s-ship" })).toEqual({ recover: true, edit: false, goOn: true, refusal: null });
    speak("en");
    const body = drawn(stopped, { offer: offers(failed, { nodeId: "ship", stepId: "s-ship" }) });
    for (const act of ["retry", "skip", "continue"]) expect(body, act).toContain(`data-testid="workflow-step-${act}"`);
    expect(drawn(stopped, { offer: offers(failed, { nodeId: "ship", stepId: "s-ship" }), skippable: false })).not.toContain("workflow-step-skip");
  });

  it("[TC-PDAUTO-349] an earlier pass and a person who may not change the run have no button", () => {
    const none = { recover: false, edit: false, goOn: false, refusal: null };
    expect(offers(failed, { nodeId: "check", stepId: "s-check-1" })).toEqual(none);
    expect(offers(failed, { nodeId: "check", stepId: "s-check-2" })).not.toEqual(none);
    expect(offers(failed, { nodeId: "ship", stepId: "s-ship" }, false)).toEqual(none);
    expect(drawn(first)).not.toContain("workflow-step-actions");
  });

  it("[TC-PDAUTO-349] a step the run has not reached is changed without a line, and one that began is not", () => {
    const live = run("running", [start, { ...group, status: "running" }, { ...first, status: "running" }]);
    expect(offers(live, { nodeId: "tell", stepId: null })).toMatchObject({ edit: true, recover: false, goOn: false });
    expect(offers(live, { nodeId: "check", stepId: "s-check-1" })).toMatchObject({ edit: false });
    // A step that waits for its turn has a line already, and is still a person's to change.
    const queued = step("s-ship", "ship", { status: "queued", started: false, startedAt: null, firstStartedAt: null, finishedAt: null });
    expect(offers(run("running", [start, queued]), { nodeId: "ship", stepId: "s-ship" })).toMatchObject({ edit: true });
  });
});

describe("a step that was tried more than once", () => {
  const tried = (over: Partial<WorkflowStepView> = {}): WorkflowStepView => step("s-tried", "ship", { attempt: 3, createdAt: clock("05:01:58"), firstStartedAt: clock("05:02:10"), startedAt: clock("05:12:35"), finishedAt: clock("05:15:51"), output: printed("done"), ...over });

  it("[TC-PDAUTO-355] counts the attempts made: the server's 0 is one, its 1 is two", () => {
    expect([0, 1, 3].map((attempt) => attemptsMade({ attempt, status: "succeeded" }))).toEqual([1, 2, 4]);
    for (const [locale, messages] of languages) {
      speak(locale);
      expect(line({ steps: [step("one", "ship")] })).not.toContain("workflow-timeline-attempts");
      expect(words(line({ steps: [step("two", "ship", { attempt: 1 })] }))).toContain(messages.workflows.runView.attempts.replace("{count}", "2"));
    }
  });

  it("[TC-PDAUTO-355] its line says when the first attempt began and the whole time", () => {
    expect(rowStart(tried())).toBe(clock("05:02:10"));
    expect(stepElapsedMs(tried(), NOW)).toBe((13 * 60 + 41) * 1000);
    // An older API says no first start: the attempt's own, as before.
    expect(rowStart(tried({ firstStartedAt: undefined }))).toBe(clock("05:12:35"));
    expect(rowStart(tried({ firstStartedAt: null, startedAt: null }))).toBe(clock("05:01:58"));
    speak("ko");
    const text = words(line({ steps: [tried()] }));
    expect(text).toContain("05:02:10");
    expect(text).not.toContain("05:12:35");
    expect(text).toContain(`${korean.workflows.runView.attempts.replace("{count}", "4")} ${took("13", "41")}`);
  });

  it("[TC-PDAUTO-355] its detail says the last attempt's own time, and a step tried once does not", () => {
    expect(lastAttempt(tried(), NOW)).toEqual({ at: clock("05:12:35"), elapsedMs: 196_000 });
    expect(lastAttempt(tried({ attempt: 0 }), NOW)).toBeNull();
    speak("ko");
    const { rows } = korean.workflows.runView;
    expect(words(drawn(tried(), { host: "build-01" }))).toContain(`${rows.lastAttempt} ${rows.lastAttemptTook.replace("{time}", "05:12:35").replace("{took}", took("3", "16"))} ${rows.exitCode} 0 ${rows.host} build-01`);
    expect(words(drawn(step("one", "ship", { output: printed("done") })))).not.toContain(korean.workflows.runView.rows.lastAttempt);
  });
});

describe("the times of a run's timeline", () => {
  it("[TC-PDAUTO-390] are of 24 hours in both languages, and midnight is 00", () => {
    for (const locale of ["en", "ko"] as const) {
      expect(formatFlowClock("2026-12-18T14:02:10Z", locale)).toBe("14:02:10");
      expect(formatFlowClock("2026-12-18T00:00:05Z", locale)).toBe("00:00:05");
      speak(locale);
      const text = words(line({ steps: [step("noon", "ship", { firstStartedAt: "2026-12-18T14:02:10Z" }), step("night", "tell", { firstStartedAt: "2026-12-18T00:00:05Z" })] }));
      expect(text).toContain("14:02:10");
      expect(text).toContain("00:00:05");
      expect(text).not.toMatch(/AM|PM|24:00/);
    }
  });
});
