import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { decisionAct, httpUrl, pullRequestName, resultLinks, shortReason, stopStep } from "../src/lib/workflows/run-end";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const lang = vi.hoisted(() => ({ locale: "en", messages: {} as unknown }));
vi.mock("$app/state", () => ({ page: { get data() { return lang; } } }));
lang.messages = english;
afterEach(() => {
  lang.locale = "en";
  lang.messages = english;
});

/**
 * The shapes are a real run's (a coding CLI on a practice repository, 2026-12-15): the issue step's
 * output with its comment, a task whose result line was the pull request's address, a repeat group that
 * names the inner step that ended it, a clean-up that ran after, and the AI's decisions as recorded.
 */
const ISSUE = "https://github.com/acme/practice/issues/1";
const PULL = "https://github.com/acme/practice/pull/101";
const COMMENT = `${ISSUE}#issuecomment-5001`;
const SENTENCE = english.workflows.runView.codes.WAIT_TIMEOUT;

let seq = 0;
function step(nodeId: string, nodeType: string, output: Record<string, unknown> | null, extra: Partial<WorkflowStepView> = {}): WorkflowStepView {
  seq++;
  const at = new Date(Date.parse("2026-12-15T11:53:00.000Z") + seq * 1000).toISOString();
  return {
    id: `s${seq}`, nodeId, nodeType, status: "succeeded", attempt: 0, branch: null, code: null, message: null, output,
    hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: at, startedAt: at, finishedAt: at, cleanup: false, ...extra,
  } as WorkflowStepView;
}

const succeeded = () => ({
  status: "succeeded",
  subject: { key: "acme/practice#1", url: ISSUE },
  steps: [
    step("start", "trigger.manual", { type: "manual" }),
    step("read", "issue.get", { key: "acme/practice#1", url: ISSUE, title: "Add a subtract function", body: "calc.py has add() only." }),
    step("ship", "agent.task", { outcome: "pushed", value: PULL, ended: "stop" }),
    step("update", "issue.update", { key: "acme/practice#1", url: ISSUE, added: [], status: null, comment: { id: "5001", url: COMMENT }, removed: [], assignee: null }),
  ],
});

const failedInRepeat = () => ({
  status: "failed",
  steps: [
    step("start", "trigger.manual", { type: "manual" }),
    step("tries", "repeat", { max: 3, pass: 1, nodeId: "work" }, { status: "failed", code: "WAIT_TIMEOUT", message: "work: The session did not settle in time (last waiting)" }),
    step("work", "agent.task", { held: "not-pressed" }, { status: "failed", code: "WAIT_TIMEOUT", message: "The session did not settle in time (last waiting)", pass: 1 }),
    step("cleanup", "cleanup.start", { code: "WAIT_TIMEOUT", nodeId: "tries", status: "failed" }, { cleanup: true }),
    step("note", "issue.update", { key: "acme/practice#2", url: ISSUE, comment: { id: "5002", url: COMMENT } }, { cleanup: true }),
  ],
});

const handedOver = () => ({
  status: "handed-over",
  steps: [
    step("start", "trigger.manual", { type: "manual" }),
    step("task", "agent.task", { held: "not-pressed" }, { branch: "waiting" }),
    step("person", "handoff", { from: [{ when: "waiting", nodeId: "task" }], message: "A person has to look." }),
  ],
});

describe("[TC-PDWEB-384] an ended run opens on what came out of it, or on the step that stopped it", () => {
  it("lists a succeeded run's pull request, its issue with its title and the comment it left", () => {
    expect(resultLinks(succeeded())).toEqual([
      { kind: "pull", url: PULL, name: "acme/practice#101" },
      { kind: "issue", url: ISSUE, name: "acme/practice#1 Add a subtract function" },
      { kind: "comment", url: COMMENT, name: "" },
    ]);
  });

  it("reads the run's data, not its node names", () => {
    const run = succeeded();
    const renamed = { ...run, steps: run.steps.map((entry, index) => ({ ...entry, nodeId: `n${index}` })) };
    expect(resultLinks(renamed)).toEqual(resultLinks(run));
    // A task whose result line is not a pull request's address is not one.
    const plain = { ...run, steps: run.steps.map((entry) => (entry.nodeType === "agent.task" ? { ...entry, output: { value: ISSUE } } : entry)) };
    expect(resultLinks(plain).map((link) => link.kind)).toEqual(["issue", "comment"]);
  });

  it("links only to web addresses, and lists nothing for a run that did not succeed", () => {
    expect(httpUrl("javascript:alert(1)")).toBeNull();
    expect(httpUrl("https://github.com/a b")).toBeNull();
    expect(pullRequestName("https://gitlab.example/group/app/-/merge_requests/7")).toBe("group/app!7");
    expect(pullRequestName("https://git.example/o/r/pulls/3")).toBe("o/r#3");
    const run = succeeded();
    const hostile = { ...run, subject: { key: "x#1", url: "javascript:alert(1)" }, steps: run.steps.map((entry) => ({ ...entry, output: { value: "javascript:alert(1)//pull/1", comment: { url: "data:text/html,hi" } } })) };
    expect(resultLinks(hostile)).toEqual([]);
    expect(resultLinks(failedInRepeat())).toEqual([]);
  });

  it("opens a failed run on the inner step of the repeat that stopped it, never on its clean-up", () => {
    expect(stopStep(failedInRepeat())?.nodeId).toBe("work");
    // Also when the clean-up failed after it.
    const run = failedInRepeat();
    expect(stopStep({ ...run, steps: run.steps.map((entry) => (entry.cleanup ? { ...entry, status: "failed" as const } : entry)) })?.nodeId).toBe("work");
  });

  it("opens a handed-over run on the step whose edge led to the hand-over", () => {
    expect(stopStep(handedOver())?.nodeId).toBe("task");
    // A hand-over from a repeat group's edge opens on the inner step the group names.
    const fromRepeat = failedInRepeat();
    const handed = { status: "handed-over", steps: [...fromRepeat.steps.filter((entry) => !entry.cleanup), step("person", "handoff", { from: [{ when: "failure", nodeId: "tries" }] })] };
    expect(stopStep(handed)?.nodeId).toBe("work");
    expect(stopStep(succeeded())).toBeNull();
  });
});

describe("[TC-PDWEB-385] a step's issue output is said in words and links", () => {
  it("draws the issue by its key and the comment as a link, never the raw JSON", () => {
    const update = succeeded().steps[3]!;
    const body = render(RunStepDetail, { props: { step: update, node: null, session: null, now: Date.parse("2026-12-15T12:00:00.000Z") } }).body;
    expect(body).toContain(`href="${COMMENT}"`);
    expect(body).toContain(`href="${ISSUE}"`);
    expect(body).toContain("View the comment");
    expect(body).not.toContain("{&quot;id&quot;");
    expect(body).not.toMatch(/<dt[^>]*>comment<\/dt>/);
  });

  it("says why a step handed a question to a person", () => {
    const task = handedOver().steps[1]!;
    const body = render(RunStepDetail, { props: { step: task, node: null, session: null, now: Date.parse("2026-12-15T12:00:00.000Z") } }).body;
    expect(body).toContain('data-testid="workflow-step-held"');
    // Said as a sentence, not again as the engine's `held` row.
    expect(body).not.toMatch(/<dt[^>]*>held<\/dt>/);
  });
});

describe("[TC-PDWEB-386] decisions in the page's language, long questions open, a failure said once", () => {
  const decisions = [
    { at: "2026-12-15T11:54:00.841Z", by: "ai", kind: "permission", answer: "allow once", reason: "Read-only commands.", question: `Bash: ls -la ${"x".repeat(300)} 😀` },
    { at: "2026-12-15T11:54:12.660Z", by: "ai", kind: "permission", answer: "refuse: Do not list the home directory.", reason: "Outside the task.", question: "Bash: ls -la ~" },
    { at: "2026-12-15T11:55:00.000Z", by: "ai", kind: "plan", answer: "approve (bypass)", reason: "The plan does the task.", question: "Plan" },
    { at: "2026-12-15T11:56:00.000Z", by: "ai", kind: "plan", answer: "send back: Keep the change to calc.py.", reason: "Too wide.", question: "Plan" },
    { at: "2026-12-15T11:57:00.000Z", by: "ai", kind: "question", answer: "refuse: as typed", reason: "", question: "What next?" },
  ];

  it("reads the engine's answer as an act and keeps the AI's own words", () => {
    expect(decisionAct(decisions[1]!)).toEqual({ act: "refuse", mode: null, words: "Do not list the home directory." });
    expect(decisionAct(decisions[2]!)).toEqual({ act: "approve", mode: "bypass", words: "" });
    // A question's answer is what was chosen or typed, as it is.
    expect(decisionAct(decisions[4]!)).toEqual({ act: null, mode: null, words: "refuse: as typed" });
  });

  it("draws the act in Korean on a Korean page and the question as a button that opens it", () => {
    lang.locale = "ko";
    lang.messages = korean;
    const body = render(RunTimeline, { props: { steps: [step("work", "agent.task", { decisions })], definition: null, selected: null, now: Date.parse("2026-12-15T12:00:00.000Z"), onSelect: () => {} } }).body;
    const answers = [...body.matchAll(/data-testid="workflow-timeline-decision-answer"[^>]*>([^<]*)</g)].map((match) => match[1]);
    const acts = korean.workflows.runView.end.acts;
    expect(answers).toEqual([
      acts.allowOnce,
      `${acts.refuse}: Do not list the home directory.`,
      acts.approveIn.replace("{mode}", korean.workflows.values.permissionMode.bypass),
      `${acts.sendBack}: Keep the change to calc.py.`,
      "refuse: as typed",
    ]);
    expect(body).not.toMatch(/>allow once</);
    expect(body.match(/<button[^>]*aria-expanded="false"[^>]*data-testid="workflow-timeline-decision-question"/g)).toHaveLength(decisions.length);
  });

  it("says the failure once: rows under it keep a short reason, the repeat's row the step it stopped at", () => {
    const run = failedInRepeat();
    const definition = { nodes: [{ id: "work", type: "agent.task", name: "Work", config: {}, position: { x: 0, y: 0 } }], edges: [] } as never;
    const draw = (said: string[]) => render(RunTimeline, { props: { steps: run.steps.slice(0, 3), definition, selected: null, now: Date.parse("2026-12-15T12:00:00.000Z"), onSelect: () => {}, said } }).body;
    expect(draw([]).split(SENTENCE)).toHaveLength(3);
    const body = draw([SENTENCE]);
    expect(body).not.toContain(SENTENCE);
    expect(body).toContain(english.workflows.runView.end.stoppedAt.replace("{step}", "Work"));
    expect(body).toContain(shortReason(SENTENCE));
    expect(shortReason(SENTENCE).length).toBeLessThan(SENTENCE.length);
  });
});
