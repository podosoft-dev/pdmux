import { applyRunEdit, parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { defaultConfig, replaceNode } from "../src/lib/workflows/graph";
import { askAboutAnswers, askAboutHosts } from "../src/lib/workflows/host-choice-form";

/** The draft of a step of a run under way: the lines of a judge that changes over are the ones the server would make of it. */

const HOST = "11111111-1111-4111-8111-111111111111";
const CHOICES = [{ id: "yes", description: "Ready" }, { id: "no", description: "Not yet" }];
type Line = [from: string, to: string, when: string];

function run(judge: Record<string, unknown>, lines: Line[]): WorkflowDefinition {
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Choose", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {} }, { id: "look", type: "session.look", config: { pick: "pick" } }, { id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Ready?", ...judge } },
      { id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "tell", type: "host.exec", config: { hostId: HOST, command: "tell" } },
    ].map((node, index) => ({ position: { x: 0, y: index * 100 }, ...node })),
    edges: ([["start", "look", "success"], ["look", "judge", "unclear"], ["pick", "tell", "success"], ...lines] as Line[]).map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })),
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}
const leaving = (definition: WorkflowDefinition): unknown[] => definition.edges.filter((edge) => edge.from === "judge").map((edge) => [edge.to, edge.when]);
const judgeOf = (definition: WorkflowDefinition): WorkflowNode => definition.nodes.find((node) => node.id === "judge")!;
/** What the server makes of the step as the page sends it. */
function served(before: WorkflowDefinition, editor: WorkflowEditor, started: ReadonlySet<string>): unknown {
  const { name, config } = judgeOf(editor.draft);
  const made = applyRunEdit(before, { action: "update", nodeId: "judge", node: { ...(name ? { name } : {}), config } }, started);
  return made.ok ? leaving(made.definition) : made.issues?.map((issue) => issue.edgeId);
}
const edited = (definition: WorkflowDefinition, started: readonly string[] = ["start"]): WorkflowEditor => new WorkflowEditor(definition, null, null, new Set(started));

describe("[TC-PDAUTO-644] a judge of a run that changes over on the run's page", () => {
  it("[TC-PDAUTO-644] to hosts and back: its line goes with it, and changed back there is nothing to send", () => {
    const before = run({ choices: CHOICES }, [["judge", "pick", "yes"], ["judge", "pick", "no"]]);
    const editor = edited(before);
    const there = askAboutHosts(editor.draft, "judge", "look", false)!;
    editor.apply(there.definition);
    expect(leaving(editor.draft)).toEqual([["pick", "decided"]]);
    expect([editor.issues, editor.dirty]).toEqual([[], true]);
    expect(served(before, editor, new Set(["start"]))).toEqual(leaving(editor.draft));
    editor.apply(askAboutAnswers(editor.draft, "judge", there.aside, defaultConfig("agent.judge"), false));
    expect([leaving(editor.draft), editor.dirty]).toEqual([leaving(before), false]);
  });

  it("[TC-PDAUTO-644] to answers: every one of them leads on, also one added, renamed or taken out afterwards", () => {
    const before = run({ choicesFrom: "look" }, [["judge", "pick", "decided"]]);
    const editor = edited(before);
    editor.apply(askAboutAnswers(editor.draft, "judge", null, defaultConfig("agent.judge"), false));
    expect(leaving(editor.draft)).toEqual([["pick", "yes"], ["pick", "no"]]);
    for (const ids of [["yes", "no", "later"], ["yes", "never", "later"], ["never", "later"]]) {
      const judge = judgeOf(editor.draft);
      editor.apply(replaceNode(editor.draft, "judge", { ...judge, config: { ...judge.config, prompt: "Ready?", choices: ids.map((id) => ({ id, description: "Why" })) } }));
      expect(leaving(editor.draft)).toEqual(ids.map((id) => ["pick", id]));
      expect(editor.issues).toEqual([]);
      expect(served(before, editor, new Set(["start"]))).toEqual(leaving(editor.draft));
    }
  });

  it("[TC-PDAUTO-644] a line that cannot follow is a problem of the step before anything is sent, as it is on the server", () => {
    const before = run({ choices: CHOICES }, [["judge", "pick", "yes"], ["judge", "tell", "no"]]);
    const editor = edited(before);
    editor.apply(askAboutHosts(editor.draft, "judge", "look", false)!.definition);
    expect(editor.index.byNode.get("judge")?.map((issue) => [issue.code, issue.edgeId])).toEqual([["EDGE_BAD_CONDITION", "e4"]]);
    expect(served(before, editor, new Set(["start"]))).toEqual(["e4"]);
    // One into a step that has started stays as well: here the pick, which the run came to another way.
    const reached = run({ choices: CHOICES }, [["judge", "pick", "yes"], ["look", "pick", "clear"]]);
    const late = edited(reached, ["start", "look", "pick"]);
    late.apply(askAboutHosts(late.draft, "judge", "look", false)!.definition);
    expect(leaving(late.draft)).toEqual([["pick", "yes"]]);
    expect(served(reached, late, new Set(["start", "look", "pick"]))).toEqual(["e3"]);
  });

  it("[TC-PDAUTO-644] a workflow's own draft keeps the lines a person drew", () => {
    const before = run({ choices: CHOICES }, [["judge", "pick", "yes"], ["judge", "pick", "no"]]);
    const editor = new WorkflowEditor(before);
    editor.apply(askAboutHosts(editor.draft, "judge", "look", false)!.definition);
    expect(leaving(editor.draft)).toEqual(leaving(before));
  });
});
