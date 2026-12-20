import { parseWorkflow, skipWays, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { fmt } from "../src/lib/i18n/index.js";
import type { Messages } from "../src/lib/i18n/messages";
import { aboutTheWay, skipQuestion, type SkipQuestion } from "../src/lib/workflows/run-skip";
import { workflowError } from "../src/lib/workflows/wording";

const copies = { en: english.workflows as unknown as Messages["workflows"], ko: korean.workflows as unknown as Messages["workflows"] } as const;
const HOST = "11111111-1111-4111-8111-111111111111";
const position = { x: 0, y: 0 };
/** What the step's author calls a branch in Korean. */
const NAMED = korean.workflows.stepStatus.queued;
type Line = [from: string, when: string, to: string];

/** A command that ends one of three ways, a look in a repeat group that an approval closes, and a step for each way on. */
function flow(lines: Line[]): WorkflowDefinition {
  const command = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, type: "host.exec", name, config: { hostId: HOST, command: "check", ...extra }, position });
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Deploy", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position },
      command("look", "Look for changes", { outcomes: [{ name: "changed", when: { exit: [3] }, labels: { ko: NAMED } }, { name: "nothing", when: { exit: [4] } }] }),
      command("ship", "Ship it"), command("tell", "Tell the team"),
      { id: "gate", type: "approval", name: "Release approval", config: { title: "Release?", options: [{ id: "go", label: "Release" }, { id: "hold", label: "Hold" }] }, position },
      { id: "loop", type: "repeat", name: "Review rounds", config: { max: 3 }, position },
      { ...command("round", "One round"), group: "loop" },
      { id: "ask", type: "approval", name: "Ask the reviewer", config: { title: "Good?", options: [{ id: "good", label: "Good" }, { id: "bad", label: "Not good" }] }, position, group: "loop" },
    ],
    edges: [["start", "success", "look"], ["round", "success", "ask"], ...lines].map(([from, when, to], index) => ({ id: `e${index}`, from, when, to })),
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}
function ask(definition: WorkflowDefinition, nodeId: string, lang: "en" | "ko" = "en"): SkipQuestion {
  return skipQuestion(definition, nodeId, { titleOf: (id) => definition.nodes.find((node) => node.id === id)?.name ?? id, copy: copies[lang], locale: lang });
}
const rows = (question: SkipQuestion) => question.ways.map((way) => [way.branch, way.label, way.to]);

/** Every step is reached, so that the definition is one the parser takes; each test says which lines leave the step it asks about. */
const REST: Line[] = [["tell", "success", "gate"], ["gate", "go", "loop"]];

describe("[TC-PDWEB-523] which way a run goes on past a skipped step", () => {
  it("[TC-PDWEB-523] without a line for success a way has to be chosen, and each says where it leads", () => {
    const question = ask(flow([["look", "changed", "ship"], ["look", "nothing", "tell"], ["look", "failure", "tell"], ...REST]), "look");
    expect(question).toMatchObject({ required: true, blocked: false, closed: [], reason: null });
    expect(rows(question)).toEqual([["failure", "As if it had failed", "Next: Tell the team"], ["changed", "changed", "Next: Ship it"], ["nothing", "nothing", "Next: Tell the team"]]);
  });

  it("[TC-PDWEB-523] with one, the usual way comes first and nothing has to be chosen; a way with two lines names both steps", () => {
    const question = ask(flow([["look", "success", "ship"], ["look", "nothing", "tell"], ["look", "nothing", "ship"], ...REST]), "look", "ko");
    const words = copies.ko.runView.skipWays;
    expect(question.required).toBe(false);
    expect(rows(question)).toEqual([[null, words.usual, fmt(words.to, { steps: "Ship it" })], ["nothing", "nothing", fmt(words.to, { steps: "Tell the team, Ship it" })]]);
    expect(ask(flow([["look", "changed", "ship"], ["look", "nothing", "tell"], ...REST]), "look", "ko").ways[0]?.label).toBe(NAMED);
  });

  it("[TC-PDWEB-523] a step with only a line for success, and the last step of a run, ask nothing", () => {
    const nothing = { ways: [], closed: [], required: false, blocked: false, reason: null };
    const definition = flow([["look", "success", "ship"], ["look", "success", "tell"], ...REST]);
    expect(ask(definition, "look")).toEqual(nothing);
    expect(ask(definition, "ship")).toEqual(nothing);
    expect(ask(definition, "gone")).toEqual(nothing);
  });

  it("[TC-PDWEB-523] a line for failure is a way on as well, its own or the one every step has", () => {
    const words = copies.ko.runView.skipWays;
    const own = ask(flow([["look", "success", "ship"], ["ship", "failure", "tell"], ...REST]), "ship", "ko");
    // Nothing follows success here, which a skip may still take.
    expect(own).toMatchObject({ required: false, blocked: false, closed: [], reason: null });
    expect(rows(own)).toEqual([[null, words.usual, words.end], ["failure", words.failed, fmt(words.to, { steps: "Tell the team" })]]);
    const every = { ...flow([["look", "success", "ship"], ["look", "success", "tell"], ...REST]), defaults: { any: { failure: "tell" } } };
    expect(rows(ask(every, "look"))).toEqual([[null, "As if it had succeeded", "Next: Ship it, Tell the team"], ["failure", "As if it had failed", "Next: Tell the team"]]);
  });

  it("[TC-PDWEB-523] a group's own ends are ways on, named with the steps after it", () => {
    const plain = flow([["look", "success", "tell"], ...REST, ["loop", "done", "ship"], ["loop", "exhausted", "ship"]]);
    // Without its approval: one inside keeps every way but success to itself.
    const question = ask({ ...plain, nodes: plain.nodes.map((node) => (node.id === "ask" ? { ...node, type: "delay", config: { ms: 1_000 } } : node)) }, "loop");
    expect(question.required).toBe(true);
    expect(rows(question)).toEqual([["done", "When done", "Next: Ship it"], ["exhausted", "When out of passes", "Next: Ship it"]]);
  });
});

describe("[TC-PDWEB-524] a skip never answers an approval", () => {
  it("[TC-PDWEB-524] an approval with lines for its answers only cannot be skipped, and the reason says what to do instead", () => {
    const definition = flow([["look", "success", "tell"], ...REST, ["loop", "done", "ship"]]);
    const gate = definition.nodes.find((node) => node.id === "gate")!;
    expect(skipWays(definition, gate)).toEqual({ branches: [], required: true, approval: "gate" });
    for (const lang of ["en", "ko"] as const) expect(ask(definition, "gate", lang)).toEqual({ ways: [], closed: [], required: false, blocked: true, reason: copies[lang].runView.skipWays.approvalStep });
  });

  it("[TC-PDWEB-524] an approval with a line for success is skipped along it, its answers closed; one that leads nowhere asks nothing", () => {
    const definition = flow([["look", "success", "tell"], ...REST, ["gate", "success", "ship"], ["gate", "hold", "ship"], ["gate", "failure", "ship"]]);
    const question = ask(definition, "gate");
    expect(question).toMatchObject({ required: false, blocked: false });
    expect(rows(question)).toEqual([[null, "As if it had succeeded", "Next: Ship it"]]);
    expect(question.closed.map((way) => [way.branch, way.to])).toEqual([["go", "Next: Review rounds"], ["hold", "Next: Ship it"]]);
    expect(question.reason).toContain("Release approval");
    const bare = { ...definition, edges: definition.edges.filter((edge) => edge.from !== "gate") };
    expect(ask(bare, "gate")).toEqual({ ways: [], closed: [], required: false, blocked: false, reason: null });
  });

  it("[TC-PDWEB-524] a group that holds an approval goes on by its line for success alone", () => {
    const lines: Line[] = [["look", "success", "tell"], ...REST, ["loop", "done", "ship"], ["loop", "bad", "ship"], ["loop", "good", "ship"]];
    // Without that line not even its own end is a person's to name, and the sentence says which step to turn to.
    for (const lang of ["en", "ko"] as const) {
      const only = ask(flow(lines), "loop", lang);
      expect(only).toEqual({ ways: [], closed: [], required: false, blocked: true, reason: fmt(copies[lang].runView.skipWays.approvalOnly, { approval: "Ask the reviewer" }) });
    }
    const question = ask(flow([...lines, ["loop", "success", "ship"]]), "loop");
    expect(question).toMatchObject({ required: false, blocked: false });
    expect(rows(question)).toEqual([[null, "As if it had succeeded", "Next: Ship it"]]);
    expect(question.closed.map((way) => [way.branch, way.to])).toEqual([["done", "Next: Ship it"], ["bad", "Next: Ship it"], ["good", "Next: Ship it"]]);
    expect(question.reason).toContain("Ask the reviewer");
  });

  it("[TC-PDWEB-524] every refusal of a skip is a sentence of its own in both languages, said in the dialog", () => {
    const codes = ["SKIP_BRANCH_REQUIRED", "SKIP_BRANCH_INVALID", "SKIP_DECIDES_APPROVAL", "APPROVAL_NEEDS_PERSON"];
    const said = codes.flatMap((code) => (["en", "ko"] as const).map((lang) => workflowError(new ApiError(code, "English from the server", code === "APPROVAL_NEEDS_PERSON" ? 403 : 409, { nodeId: "look", branches: ["changed"] }), copies[lang])));
    expect(new Set(said).size).toBe(codes.length * 2);
    for (const sentence of said) expect(sentence).not.toMatch(/English from the server|[A-Z]{3,}_/u);
    expect(said.filter((sentence) => [copies.en.errors.generic, copies.ko.errors.generic].includes(sentence))).toEqual([]);
    expect(codes.every(aboutTheWay)).toBe(true);
    expect(aboutTheWay("RUN_REVISION_CHANGED")).toBe(false);
  });
});
