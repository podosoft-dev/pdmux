/**
 * How a template's run can end, walked from its definition: every branch of every step, as
 * `takenEdges` reads it (named edges, else `success` ones, a failure with no edge fails the run)
 * and as a repeat group takes what its steps leave (WORKFLOW_NODE_TYPES `repeat`). A step that
 * gains a branch, or a template that is added, is walked too, so a branch with no edge fails here.
 */
import { HANDOFF_TYPE, REPEAT_TYPE, edgeConditions, effectiveEdges, repeatBody, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { TEMPLATE_QUESTIONS, TEMPLATE_RUNS, WORKFLOW_TEMPLATE_IDS, workflowTemplate, type TemplateAnswers } from "../src/lib/workflows/templates";

type End = "succeeded" | "handed-over" | "failed";
interface Walked {
  /** The steps and the branch each ended on; a hand-over has none. */
  steps: Array<[string, string]>;
  end: End;
}

/** The branches a step may end on: its own when it has some, else `success`; and `failure`. */
function branches(node: WorkflowNode): string[] {
  if (node.type === HANDOFF_TYPE) return [];
  const own = edgeConditions(node).filter((branch) => branch !== "success" && branch !== "failure");
  return [...(own.length > 0 ? own : ["success"]), "failure"];
}

/** Every way a run of `definition` can go from its trigger to its end. */
function walk(definition: WorkflowDefinition): Walked[] {
  const edges = effectiveEdges(definition);
  const byId = new Map(definition.nodes.map((node) => [node.id, node]));
  const out = (id: string) => edges.filter((edge) => edge.from === id);
  const walked: Walked[] = [];
  const visit = (id: string, steps: Array<[string, string]>): void => {
    const node = byId.get(id);
    if (!node) throw new Error(`no node ${id}`);
    if (node.type === HANDOFF_TYPE) return void walked.push({ steps: [...steps, [id, ""]], end: "handed-over" });
    if (node.type === REPEAT_TYPE) {
      const entry = repeatBody(definition, id).entry;
      if (entry === null) throw new Error(`${id} has no entry`);
      return visit(entry, steps);
    }
    for (const branch of branches(node)) leave(node, branch, [...steps, [id, branch]]);
  };
  const follow = (targets: string[], steps: Array<[string, string]>): void => {
    if (targets.length === 0) walked.push({ steps, end: "succeeded" });
    for (const target of targets) visit(target, steps);
  };
  const leave = (node: WorkflowNode, branch: string, steps: Array<[string, string]>): void => {
    if (steps.filter(([id, taken]) => id === node.id && taken === branch).length > 1) return;
    const from = out(node.id);
    const group = node.group ? byId.get(node.group) : undefined;
    const named = from.filter((edge) => edge.when === branch);
    if (named.length > 0) {
      for (const edge of named) {
        // "Again": the last pass ends the group exhausted.
        if (group && edge.to === group.id) leave(group, "exhausted", [...steps, [group.id, "exhausted"]]);
        else visit(edge.to, steps);
      }
      return;
    }
    // What a step inside leaves unhandled ends the group with it, when it is a failure or the group has an edge for it.
    if (group && branch !== "success" && (branch === "failure" || out(group.id).some((edge) => edge.when === branch))) return leave(group, branch, [...steps, [group.id, branch]]);
    if (branch === "failure") {
      if (node.onError === "continue") return follow(from.filter((edge) => edge.when === "success").map((edge) => edge.to), steps);
      return void walked.push({ steps, end: "failed" });
    }
    const success = from.filter((edge) => edge.when === "success").map((edge) => edge.to);
    // A pass with nothing left to run ends the group done.
    if (success.length === 0 && group) return leave(group, "done", [...steps, [group.id, "done"]]);
    follow(success, steps);
  };
  const trigger = definition.nodes.find((node) => node.type.startsWith("trigger."));
  if (!trigger) throw new Error("no trigger");
  visit(trigger.id, []);
  return walked;
}

/** A step that does what a person or an AI is waited on for: an agent's turn, a judge, a check of the session. */
const acts = (node: WorkflowNode): boolean => node.type.startsWith("agent.") || node.type === "session.check";

/** A step that hands the run's result to somebody: a person's answer, a notice, an issue closed or told its pull request. */
function tells(node: WorkflowNode, branch: string): boolean {
  if (node.type === "approval") return branch !== "failure" && branch !== "timeout";
  if (node.type === "notify") return branch === "success";
  // The issue's own stage says it, also where the notice after it did not go out.
  if (node.type === "issue.move") return branch === "moved";
  if (node.type !== "issue.update" || branch !== "success") return false;
  return typeof node.config.status === "string" || String(node.config.comment ?? "").includes("nodes.ship.output.value");
}

const ANSWERS: Record<string, Omit<TemplateAnswers, "runs" | "progress">> = {
  github: { connection: "github", project: "acme/app", label: "queue", author: "" },
  jira: { connection: "jira", project: "OPS", label: "queue", author: "" },
};

/** Every definition the gallery can make: each template, each way of running, with and without the progress labels. */
function variants(): Array<{ name: string; definition: WorkflowDefinition }> {
  const all: Array<{ name: string; definition: WorkflowDefinition }> = [];
  for (const [locale, catalog] of [["en", english], ["ko", korean]] as const) {
    for (const id of WORKFLOW_TEMPLATE_IDS) {
      const questions = TEMPLATE_QUESTIONS[id];
      if (!questions) {
        all.push({ name: `${id} ${locale}`, definition: workflowTemplate(id, catalog.workflows.templates, locale) });
        continue;
      }
      for (const runs of TEMPLATE_RUNS) {
        for (const progress of questions.progress ? [null, { started: "doing", done: "done", blocked: "stuck" }] : [null]) {
          const answers: TemplateAnswers = { ...ANSWERS[questions.tracker ?? "github"], runs, progress };
          all.push({ name: `${id} ${runs}${progress ? " labels" : ""} ${locale}`, definition: workflowTemplate(id, catalog.workflows.templates, locale, answers) });
        }
      }
    }
  }
  return all;
}

describe("[TC-PDWEB-408] no template ends a run succeeded without its result", () => {
  for (const { name, definition } of variants()) {
    it(`${name}: every branch after an agent's step ends handed over, failed, or after its result was told`, () => {
      const byId = new Map(definition.nodes.map((node) => [node.id, node]));
      const untold: string[] = [];
      for (const path of walk(definition)) {
        if (path.end !== "succeeded") continue;
        // A command that is `exit 1` never succeeds: it ends the run as failed.
        if (path.steps.some(([id, branch]) => branch === "success" && JSON.stringify(byId.get(id)?.config.args ?? []).startsWith('["-c","exit 1"'))) continue;
        // The coding CLI never started, so there is no result; a notice was tried.
        if (path.steps.some(([id, branch]) => byId.get(id)?.type === "agent.start" && branch === "failure") && path.steps.some(([id]) => byId.get(id)?.type === "notify")) continue;
        const last = path.steps.findLastIndex(([id]) => acts(byId.get(id) as WorkflowNode));
        if (last < 0) continue;
        if (!path.steps.slice(last).some(([id, branch]) => tells(byId.get(id) as WorkflowNode, branch))) untold.push(path.steps.map(([id, branch]) => `${id}:${branch}`).join(" > "));
      }
      expect(untold).toEqual([]);
    });
  }

  for (const runs of TEMPLATE_RUNS) {
    it(`issue to pull request (${runs}): a push that names no pull request tells the issue and hands the run over`, () => {
      const definition = workflowTemplate("issueEndToEnd", english.workflows.templates, "en", { ...ANSWERS.github, progress: null, runs });
      const byId = new Map(definition.nodes.map((node) => [node.id, node]));
      const ship = byId.get("ship") as WorkflowNode;
      const after = walk(definition).filter((path) => path.steps.some(([id, branch]) => id === "ship" && branch !== "pushed"));
      expect(new Set(after.flatMap((path) => path.steps.filter(([id]) => id === "ship").map(([, branch]) => branch)))).toEqual(new Set(branches(ship).filter((branch) => branch !== "pushed")));
      for (const path of after) {
        expect(path.end).toBe("handed-over");
        const from = path.steps.findIndex(([id]) => id === "ship");
        const told = path.steps.slice(from).find(([id]) => byId.get(id)?.type === "issue.update");
        expect(told && byId.get(told[0])?.config.comment).toBe(english.workflows.templates.issueEndToEnd.unshippedComment);
      }
    });
  }
});
