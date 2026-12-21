import { parseWorkflow, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { agentRunResult, resumedText } from "../src/lib/workflows/agent-run-view";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { failureWords } from "../src/lib/workflows/error-words";
import { configBack, configWith, issueText, nodeFields, RESUME_PLACES, resumeChoices } from "../src/lib/workflows/node-form";
import { conversationCostOf } from "../src/lib/workflows/run-costs";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));
const languages = [["en", english], ["ko", korean]] as const;
const speak = (locale: string): void => void (page.data = { locale, messages: locale === "en" ? english : korean });

type Json = Record<string, unknown>;
const HOST = "11111111-1111-4111-8111-111111111111";
const position = { x: 0, y: 0 };
const claude = (id: string, config: Json = {}, extra: Json = {}): Json => ({ id, type: "agent.run", config: { prompt: "Go on", timeLimitMinutes: 60, ...config }, position, ...extra });
const command = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: "check.sh" }, position, ...extra });
const ask = (id: string): Json => ({ id, type: "approval", config: { title: "Go on?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }, position });
/** The steps after a manual start, and their lines: `from to when`, the outcome left out for a success. */
function flow(nodes: Json[], lines: string[], more: Json = {}): WorkflowDefinition {
  const edges = lines.map((line, index) => {
    const [from, to, when = "success"] = line.split(" ");
    return { id: `e${index}`, from, to, when };
  });
  return { schema: "pdmux.workflow/v1", name: "Flow", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position }, ...nodes], edges, ...more } as unknown as WorkflowDefinition;
}
const of = (definition: WorkflowDefinition, id: string): WorkflowNode => definition.nodes.find((node) => node.id === id)!;
const offered = (definition: WorkflowDefinition, id = "apply"): Json => Object.fromEntries(resumeChoices(definition, of(definition, id)).map((choice) => [choice.id, choice.about]));
const codes = (definition: WorkflowDefinition): string[] => {
  const parsed = parseWorkflow(definition);
  return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.nodeId}: ${issue.path.replace(/^.*\.config\./u, "")} ${issue.code}`);
};

describe("[TC-PDWEB-534] the steps an agent.run can go on with", () => {
  const plan = claude("plan", { hostId: HOST });
  const apply = claude("apply", { resume: "plan" });
  const group = { id: "again", type: "repeat", config: { max: 3 }, position };
  const inside = { group: "again" };

  it("[TC-PDWEB-534] offers every step that can come before it, and says of one a run may pass by what happens then", () => {
    expect(offered(flow([plan, ask("ok"), apply], ["start plan", "plan ok", "ok apply yes"]))).toEqual({ plan: null });
    expect(offered(flow([claude("first", { hostId: HOST }), plan, apply], ["start first", "first plan", "plan apply"]))).toEqual({ first: null, plan: null });
    expect(offered(flow([command("check"), plan, apply], ["start check", "check plan", "check apply failure", "plan apply"]))).toEqual({ plan: "maybe" });
    expect(offered(flow([ask("ok"), command("build"), plan, apply], ["start ok", "start build", "ok plan yes", "plan apply", "build apply"]))).toEqual({ plan: "maybe" });
    // A draft may hold a circle.
    expect(offered(flow([plan, command("a"), command("b"), apply], ["start a", "a b", "b a", "b plan", "plan apply"]))).toEqual({ plan: null });
  });

  it("[TC-PDWEB-534] one that does not come before it stands behind the others, with the reason", () => {
    const late = flow([claude("tell", { hostId: HOST }), plan, command("check"), claude("look", { hostId: HOST }), apply], ["start plan", "plan check", "check apply", "check look failure", "look apply", "apply tell"]);
    expect(offered(late)).toEqual({ plan: null, look: "maybe", tell: "later" });
    expect(resumeChoices(late, of(late, "apply")).map((choice) => choice.id)).toEqual(["plan", "look", "tell"]);
    // Beside it, with nothing that brings them together: which of them runs first nobody knows.
    expect(offered(flow([plan, apply], ["start plan", "start apply"]))).toEqual({ plan: "later" });
  });

  it("[TC-PDWEB-534] in and after a repeat group: its first step is never passed by, a later one may be", () => {
    expect(offered(flow([group, claude("plan", { hostId: HOST }, inside), command("check", inside), apply], ["start again", "plan check", "check again failure", "again apply done"]))).toEqual({ plan: null });
    expect(offered(flow([plan, group, claude("apply", { resume: "plan" }, inside)], ["start plan", "plan again"]))).toEqual({ plan: null });
    expect(offered(flow([group, command("check", inside), claude("plan", { hostId: HOST }, inside), apply], ["start again", "check plan failure", "again apply done"]))).toEqual({ plan: "maybe" });
    const within = [group, claude("plan", { hostId: HOST }, inside), command("check", inside), claude("apply", { resume: "plan" }, inside)];
    expect(offered(flow(within, ["start again", "plan check", "check apply"]))).toEqual({ plan: null });
  });

  it("[TC-PDWEB-534] what is offered is what a save takes, and nothing else is", () => {
    const flows = [
      flow([plan, ask("ok"), apply], ["start plan", "plan ok", "ok apply yes"]),
      flow([command("check"), plan, apply], ["start check", "check plan", "check apply failure", "plan apply"]),
      flow([group, command("check", inside), claude("plan", { hostId: HOST }, inside), apply], ["start again", "check plan failure", "again apply done"]),
      flow([plan, apply], ["start plan", "start apply"]),
      flow([plan, apply], ["start apply", "apply plan"]),
    ];
    const taken = flows.map((definition) => !codes(definition).includes("apply: resume AGENT_RUN_RESUME_INVALID"));
    expect(taken).toEqual([true, true, true, false, false]);
    expect(flows.map((definition) => offered(definition).plan !== "later")).toEqual(taken);
  });
});

describe("[TC-PDWEB-534] where a step that goes on with another runs", () => {
  const OWN = { hostId: HOST, prompt: "Go on", cwd: "~/work", timeLimitMinutes: 60 };
  const names = (config: Json): string[] => nodeFields("agent.run", config).map((field) => field.name);

  it("[TC-PDWEB-534] asks for the step first, and for no host, session and folder once one is chosen", () => {
    expect(names(OWN).slice(0, 2)).toEqual(["resume", "session"]);
    expect(names(OWN)).toEqual(expect.arrayContaining([...RESUME_PLACES]));
    const chosen = configWith("agent.run", OWN, "resume", "plan");
    expect(chosen).toEqual({ prompt: "Go on", timeLimitMinutes: 60, resume: "plan" });
    expect(names(chosen).filter((name) => RESUME_PLACES.includes(name))).toEqual([]);
    expect(names(chosen)).toEqual(expect.arrayContaining(["resume", "prompt", "model", "timeLimitMinutes"]));
  });

  it("[TC-PDWEB-534] choosing none gives them back as they were, with what was changed meanwhile", () => {
    const back = (now: Json): Json => configBack(configWith("agent.run", now, "resume", undefined), OWN, RESUME_PLACES);
    const chosen = configWith("agent.run", OWN, "resume", "plan");
    // To the letter: a draft that is again what was saved has nothing to save.
    expect(JSON.stringify(back(chosen))).toBe(JSON.stringify(OWN));
    expect(back({ ...chosen, prompt: "Go on, please", model: "opus" })).toEqual({ ...OWN, prompt: "Go on, please", model: "opus" });
    // A step that was saved with one has nothing to give back.
    expect(configBack(configWith("agent.run", chosen, "resume", undefined), undefined, RESUME_PLACES)).toEqual({ prompt: "Go on", timeLimitMinutes: 60 });
  });

  it("[TC-PDWEB-534] a host that a file brought along stays in sight until it is cleared: hidden, it would refuse every save", () => {
    const brought = { ...OWN, resume: "plan" };
    expect(names(brought)).toEqual(expect.arrayContaining(["hostId", "cwd"]));
    expect(names(brought)).not.toContain("session");
    expect(configWith("agent.run", brought, "prompt", "x")).toMatchObject({ hostId: HOST, cwd: "~/work" });
    expect(names(configWith("agent.run", brought, "hostId", undefined))).not.toContain("hostId");
  });

  it("[TC-PDWEB-534] the panel draws it so, and says what there is to know on the page", () => {
    speak("en");
    const words = english.workflows.sheet.resume;
    const panel = (definition: WorkflowDefinition): string =>
      render(NodePanel, { props: { editor: new WorkflowEditor(definition), nodeId: "apply", hosts: [], editable: true, placement: "side", onDeleteNode: () => {}, onCancel: () => {}, onApply: () => {} } as never }).body;
    const lines = ["start plan", "plan apply"];
    const fresh = panel(flow([claude("plan", { hostId: HOST }, { name: "Plan it" }), claude("apply", OWN)], lines));
    for (const field of ["resume", ...RESUME_PLACES]) expect(fresh).toContain(`data-field="${field}"`);
    expect(fresh).not.toContain(words.place);
    const goesOn = panel(flow([claude("plan", { hostId: HOST }, { name: "Plan it" }), claude("apply", { resume: "plan" })], lines));
    for (const field of RESUME_PLACES) expect(goesOn).not.toContain(`data-field="${field}"`);
    expect(goesOn).toContain("Plan it");
    expect(goesOn).toContain(words.place);
    expect(goesOn).not.toContain(words.maybe);
    // Where a run may pass that step by, the page says so before a run ends for it.
    const past = panel(flow([command("check"), claude("plan", { hostId: HOST }), claude("apply", { resume: "plan" })], ["start check", "check plan", "check apply failure", "plan apply"]));
    expect(past).toContain(`${words.place} ${words.maybe}`);
    expect(panel(flow([claude("apply", OWN)], ["start apply"]))).toContain(words.alone);
  });
});

describe("[TC-PDWEB-535] why it does not go on", () => {
  const plan = claude("plan", { hostId: HOST });

  it("[TC-PDWEB-535] the editor says before a save what a save would refuse, and nothing of a step that is right", () => {
    const right = flow([plan, claude("apply", { resume: "plan" })], ["start plan", "plan apply"]);
    expect(codes(right)).toEqual([]);
    expect(codes(flow([plan, claude("apply", { resume: "gone" })], ["start plan", "plan apply"]))).toEqual(["apply: resume AGENT_RUN_RESUME_INVALID"]);
    expect(codes(flow([plan, claude("apply", { resume: "apply" })], ["start plan", "plan apply"]))).toEqual(["apply: resume AGENT_RUN_RESUME_INVALID"]);
    expect(codes(flow([plan, command("check"), claude("apply", { resume: "check" })], ["start plan", "plan check", "check apply"]))).toEqual(["apply: resume AGENT_RUN_RESUME_INVALID"]);
    expect(codes(flow([plan, claude("apply", { resume: "plan", cwd: "/srv" })], ["start plan", "plan apply"]))).toEqual(["apply: cwd AGENT_RUN_RESUME_PLACE"]);
    // Without one it still needs a place of its own.
    expect(codes(flow([plan, claude("apply")], ["start plan", "plan apply"]))).toEqual(["apply: session SESSION_REF_REQUIRED"]);
  });

  it.each(languages)("[TC-PDWEB-535] each code is a sentence of its own, with what to do about it (%s)", (locale, catalogue) => {
    speak(locale);
    const copy = catalogue.workflows;
    const said = [
      ...["AGENT_RUN_RESUME_INVALID", "AGENT_RUN_RESUME_PLACE"].map((code) => issueText({ code }, copy as never)),
      ...["AGENT_RUN_NO_CONVERSATION", "AGENT_RUN_CONVERSATION_BUSY"].map((code) => failureWords({ code, message: "English from the server" }, copy.runView.noReason, copy.runView.cleanup.codes, copy.runView.codes).text),
    ];
    expect(new Set(said).size).toBe(4);
    for (const one of said) {
      expect(one).toMatch(/[.] \S.*[.]$/u);
      expect(one).not.toBe(copy.issues.other);
      expect(one).not.toMatch(/English from the server|resume|AGENT_RUN/u);
    }
  });
});

describe("[TC-PDWEB-534] a step that went on with another, on the run's page", () => {
  const node = claude("apply", { resume: "plan" }) as unknown as WorkflowNode;
  const step = (output: Json): WorkflowStepView =>
    ({ id: "s", nodeId: "apply", nodeType: "agent.run", status: "succeeded", attempt: 0, branch: "success", code: null, message: null, output, hostId: HOST, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: "2026-12-19T01:00:00.000Z", firstStartedAt: null, startedAt: "2026-12-19T01:00:00.000Z", finishedAt: "2026-12-19T01:09:00.000Z" }) as unknown as WorkflowStepView;
  const OUTPUT = { answer: "Done.", turns: 4, conversationId: "c-1", cwd: "/home/me/portal", costUsd: 0.4, totalCostUsd: 1.6 };

  it.each(languages)("[TC-PDWEB-534] says which step it went on with, where it worked, and what the whole conversation cost (%s)", (locale, catalogue) => {
    speak(locale);
    const copy = catalogue.workflows;
    const titleOf = (id: string): string => (id === "plan" ? "Plan it" : id);
    expect(resumedText(node, titleOf, copy as never)).toContain("“Plan it”");
    expect([resumedText(claude("apply") as never, titleOf, copy as never), resumedText({ ...node, type: "host.exec" }, titleOf, copy as never), resumedText(null, titleOf, copy as never)]).toEqual([null, null, null]);
    const body = render(RunStepDetail, { props: { step: step(OUTPUT), node, session: null, now: 0, titleOf } }).body;
    expect(body).toContain('data-testid="workflow-step-resumed"');
    expect(body).toContain("“Plan it”");
    expect(body).toMatch(/data-testid="workflow-agent-run-cwd"[^>]*>[^<]*(?:<!--[^>]*-->)?\/home\/me\/portal/u);
    expect(body).toContain('data-testid="workflow-step-conversation-cost"');
    // Said in words, so not listed again by the engine's names for them.
    expect(body).not.toMatch(/totalCostUsd|>\s*cwd\s*</u);
    expect(render(RunStepDetail, { props: { step: step(OUTPUT), node: null, session: null, now: 0 } }).body).not.toContain("workflow-step-resumed");
  });

  it("[TC-PDWEB-534] the cost of the conversation is said only where it is another figure than the step's own", () => {
    expect([conversationCostOf(step(OUTPUT)), conversationCostOf(step({ ...OUTPUT, totalCostUsd: 0.4 })), conversationCostOf(step({ costUsd: 0.4 })), conversationCostOf(step({ totalCostUsd: "1.6" }))]).toEqual([1.6, null, null, null]);
    expect(agentRunResult(step({ cwd: "/srv" }), english.workflows as never, "en")).toMatchObject({ cwd: "/srv", answer: "" });
  });
});
