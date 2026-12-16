import { describe, expect, it } from "bun:test";
import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowEdge, type WorkflowNode } from "@pdmux/core";

import { approvalWeakening, continuePastApproval } from "./approval-gate";
import { approvalsIn } from "./approval-groups";

const at = { x: 0, y: 0 };
type Drawn = [from: string, to: string, when?: string];
type Draft = { nodes: Array<Partial<WorkflowNode> & Pick<WorkflowNode, "id" | "type">>; edges: Drawn[] };

const step = (id: string, group?: string): Draft["nodes"][number] => ({ id, type: "notify", config: { title: id }, ...(group ? { group } : {}) });
const loop = (id: string, group?: string): Draft["nodes"][number] => ({ id, type: "repeat", config: { max: 2 }, ...(group ? { group } : {}) });
const gate = (group?: string): Draft["nodes"][number] => ({ id: "gate", type: "approval", config: { title: "Ship it?", options: [{ id: "ship", label: "Ship" }, { id: "stop", label: "Stop" }] }, ...(group ? { group } : {}) });
const check = (group?: string): Draft["nodes"][number] => ({ id: "check", type: "condition", config: { left: "{{ run.id }}", op: "exists" }, ...(group ? { group } : {}) });

const raw = ({ nodes, edges }: Draft): { nodes: WorkflowNode[]; edges: WorkflowEdge[] } => ({
  nodes: nodes.map((node) => ({ config: {}, position: at, ...node })),
  edges: edges.map(([from, to, when = "success"], index) => ({ id: `e${index}`, from, to, when })),
});

function parsed(draft: Draft): WorkflowDefinition {
  const read = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "Ship in a loop", inputs: [], ...raw(draft) });
  if (!read.ok) throw new Error(JSON.stringify(read.issues));
  return read.definition;
}

const START: Draft["nodes"][number] = { id: "start", type: "trigger.manual" };

/** start → work[ gate(ship: deploy, stop: another pass) ] → done: release → wrap; exhausted: note. */
const grouped = (change: (draft: Draft) => void = () => undefined): WorkflowDefinition => {
  const draft: Draft = {
    nodes: [START, loop("work"), gate("work"), step("deploy", "work"), step("release"), step("wrap"), step("note")],
    edges: [["start", "work"], ["gate", "deploy", "ship"], ["gate", "work", "stop"], ["work", "release", "done"], ["release", "wrap"], ["work", "note", "exhausted"]],
  };
  change(draft);
  return parsed(draft);
};
const without = (draft: Draft, from: string, to: string): void => void draft.edges.splice(draft.edges.findIndex((edge) => edge[0] === from && edge[1] === to), 1);
const around = (node: string): { approval: string; reason: string } => ({ approval: "gate", reason: `It lets ${node} run without passing the approval gate` });

describe("[TC-PDAUTO-247] an approval inside a repeat group guards what follows the group", () => {
  it("[TC-PDAUTO-247] refuses a line that reaches a step after the group another way, added or moved", () => {
    expect(approvalWeakening(grouped(), grouped())).toBeNull();
    expect(approvalWeakening(grouped(), grouped((draft) => draft.edges.push(["start", "release"])))).toEqual(around("release"));
    expect(approvalWeakening(grouped(), grouped((draft) => { without(draft, "work", "release"); draft.edges.push(["start", "release"]); }))).toEqual(around("release"));
    // Two steps on, and from a step put in beside the group.
    expect(approvalWeakening(grouped(), grouped((draft) => draft.edges.push(["start", "wrap"])))).toEqual(around("wrap"));
    expect(approvalWeakening(grouped(), grouped((draft) => { draft.nodes.push(step("side")); draft.edges.push(["start", "side"], ["side", "release"]); }))).toEqual(around("release"));
  });

  it("[TC-PDAUTO-247] refuses a pass that can end without the approval, and the end its other answer takes leading where the first does", () => {
    const skips = grouped((draft) => { draft.nodes.push(check("work")); draft.edges.push(["check", "gate", "true"]); });
    expect(approvalWeakening(grouped(), skips)).toMatchObject({ approval: "gate" });
    // Already there, that branch is as it was: an edit elsewhere is not held to it.
    expect(approvalWeakening(skips, skips)).toBeNull();
    // `stop` asks for another pass; at the last one the group ends `exhausted`, which went to `note`.
    const exhausted = grouped((draft) => { without(draft, "work", "note"); draft.edges.push(["work", "release", "exhausted"], ["wrap", "note"]); });
    expect(approvalWeakening(grouped(), exhausted)).toEqual({ approval: "gate", reason: "It gives an answer of the approval gate a way to release through its group" });
  });

  it("[TC-PDAUTO-247] holds for the `success` end of a group too", () => {
    const plain = (extra: Drawn[] = []): WorkflowDefinition => parsed({ nodes: [START, loop("work"), gate("work"), step("deploy", "work"), step("release")], edges: [["start", "work"], ["gate", "deploy", "ship"], ["gate", "work", "stop"], ["work", "release"], ...extra] });
    expect(approvalWeakening(plain(), plain())).toBeNull();
    expect(approvalWeakening(plain(), plain([["start", "release"]]))).toEqual(around("release"));
  });

  it("[TC-PDAUTO-247] leaves edits that pass no approval alone: a step after the group, before it, before the approval in it", () => {
    const edits: Array<[string, (draft: Draft) => void]> = [
      ["between the group and the next step", (draft) => { without(draft, "work", "release"); draft.nodes.push(step("tell")); draft.edges.push(["work", "tell", "done"], ["tell", "release"]); }],
      ["after the last step", (draft) => { draft.nodes.push(step("later")); draft.edges.push(["wrap", "later"]); }],
      ["before the group", (draft) => { without(draft, "start", "work"); draft.nodes.push(step("first")); draft.edges.push(["start", "first"], ["first", "work"]); }],
      ["after the approval's answer, in the group", (draft) => { draft.nodes.push(step("more", "work")); draft.edges.push(["deploy", "more"]); }],
      ["a step beside the group that leads nowhere the approval guards", (draft) => { draft.nodes.push(step("side")); draft.edges.push(["start", "side"]); }],
    ];
    for (const [name, edit] of edits) expect(approvalWeakening(grouped(), grouped(edit)), name).toBeNull();
  });

  it("[TC-PDAUTO-247] a continue past the group is held to the approval's answer as before", () => {
    const answered = (branch: string | null, status = "succeeded"): Parameters<typeof continuePastApproval>[1] => [{ nodeId: "gate", status, branch, decision: branch ? { option: branch } : null, pass: 1 }];
    expect(continuePastApproval(grouped(), answered("ship"), "release")).toBeNull();
    expect(continuePastApproval(grouped(), answered(null, "timed-out"), "release")).toBe("gate");
    // `hold` has no edge: the answer ends the pass, and the group goes on. Whoever gave it let that happen.
    const quiet = grouped((draft) => { (draft.nodes.find((node) => node.id === "gate")!.config as { options: unknown[] }).options.push({ id: "hold", label: "Hold" }); });
    expect(continuePastApproval(quiet, answered("hold"), "release")).toBeNull();
    expect(continuePastApproval(quiet, answered(null, "skipped"), "release")).toBe("gate");
    // Inside the group the pass starts again, so the approval asks again.
    expect(continuePastApproval(grouped(), answered(null, "timed-out"), "deploy")).toBeNull();
  });
});

describe("[TC-PDAUTO-248] wherever in the group the approval is", () => {
  it("[TC-PDAUTO-248] on one branch of it only, with another that ends the pass without asking", () => {
    const branch = (extra: Drawn[] = []): WorkflowDefinition => parsed({
      nodes: [START, loop("work"), check("work"), gate("work"), step("deploy", "work"), step("quick", "work"), step("release")],
      edges: [["start", "work"], ["check", "gate", "true"], ["check", "quick", "false"], ["gate", "deploy", "ship"], ["gate", "work", "stop"], ["work", "release", "done"], ...extra],
    });
    expect(approvalWeakening(branch(), branch())).toBeNull();
    expect(approvalWeakening(branch(), branch([["start", "release"]]))).toEqual(around("release"));
    expect(approvalWeakening(branch(), branch([["quick", "deploy"]]))).toEqual(around("deploy"));
    expect(approvalsIn(branch(), "work")).toEqual(["gate"]);
  });

  it("[TC-PDAUTO-248] also what only the way without it leads to after the group", () => {
    // `quick` asks for another pass, so the group ends `exhausted` only past the branch that does not ask.
    const late = (extra: Drawn[] = []): WorkflowDefinition => parsed({
      nodes: [START, loop("work"), check("work"), gate("work"), step("deploy", "work"), step("quick", "work"), step("release"), step("note")],
      edges: [["start", "work"], ["check", "gate", "true"], ["check", "quick", "false"], ["quick", "work"], ["gate", "deploy", "ship"], ["gate", "deploy", "stop"], ["work", "release", "done"], ["work", "note", "exhausted"], ...extra],
    });
    expect(approvalWeakening(late(), late())).toBeNull();
    expect(approvalWeakening(late(), late([["start", "note"]]))).toEqual(around("note"));
  });

  it("[TC-PDAUTO-248] in a group inside the group", () => {
    // A definition does not hold this today (`REPEAT_NESTED`); the check does not rest on that.
    const nested = (extra: Drawn[] = []): ReturnType<typeof raw> => raw({
      nodes: [START, loop("outer"), loop("inner", "outer"), gate("inner"), step("deploy", "inner"), step("tidy", "outer"), step("release")],
      edges: [["start", "outer"], ["gate", "deploy", "ship"], ["gate", "inner", "stop"], ["inner", "tidy", "done"], ["outer", "release", "done"], ...extra],
    });
    expect(approvalWeakening(nested(), nested())).toBeNull();
    expect(approvalWeakening(nested(), nested([["start", "release"]]))).toEqual(around("release"));
    expect(approvalsIn(nested(), "outer")).toEqual(["gate"]);
    expect(approvalsIn(nested(), "inner")).toEqual(["gate"]);
    expect(continuePastApproval(nested(), [{ nodeId: "gate", status: "timed-out", branch: null, decision: null, pass: 1 }], "release")).toBe("gate");
    expect(continuePastApproval(nested(), [{ nodeId: "gate", status: "succeeded", branch: "ship", decision: { option: "ship" }, pass: 1 }], "release")).toBeNull();
  });
});
