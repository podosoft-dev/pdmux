import { describe, expect, it } from "vitest";
import { parseWorkflow, type WorkflowBlock, type WorkflowDefinition } from "@pdmux/core";
import { addNode, insertBetween, removeNodes } from "../src/lib/workflows/graph";
import { availableBlocks, BLOCK_CALL, bodyOf, callsIn, deleteBlock, editorIssue, setBlock, withBody, withResult } from "../src/lib/workflows/local-blocks";
import { leftApprovers, namesApprovers, withoutApprovers } from "../src/lib/workflows/approval-facts";

const position = { x: 0, y: 0 };
const document: WorkflowDefinition = {
  schema: "pdmux.workflow/v1",
  name: "Blocks",
  inputs: [],
  nodes: [{ id: "start", type: "trigger.manual", config: {}, position }],
  edges: [],
};
const empty: WorkflowBlock = { id: "report", inputs: ["why"], entry: "", nodes: [], edges: [], exits: [] };
const first = addNode(bodyOf(empty, document), "notify", { position }).definition;
const report = withBody(empty, { ...first, nodes: first.nodes.map((node) => ({ ...node, config: { title: "{{ block.why }}" } })) });

describe("local blocks in the editor", () => {
  it("[TC-PDAUTO-703] edits one body, moves its exit as it grows, and keeps its calls distinct", () => {
    expect(report).toMatchObject({ entry: "notify", exits: [{ from: "notify", when: "success", result: "done" }] });
    const second = addNode(bodyOf(report, document), "notify", { position, after: "notify" });
    const longer = withBody(withResult(report, "notify", "success", "sent"), second.definition);
    expect(longer.exits).toEqual([{ from: second.id, when: "success", result: "sent" }]);
    expect(second.definition.blocks).toBeUndefined();
    const one = addNode(setBlock(document, report), BLOCK_CALL, { position, after: "start", block: report });
    const two = addNode(one.definition, BLOCK_CALL, { position, after: one.id, block: report });
    const calls = callsIn(two.definition, report.id);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.config.inputs).not.toBe(calls[1]?.config.inputs);
    expect(two.definition.edges[1]?.when).toBe("done");
    expect(deleteBlock(two.definition, report.id)).toBe(two.definition);
    const renamed = setBlock(two.definition, { ...report, inputs: ["why", "where"] });
    for (const call of callsIn(renamed, report.id)) expect(call.config.inputs).toEqual({ why: "", where: "" });
    expect(deleteBlock(removeNodes(two.definition, [one.id, two.id]), report.id)).toEqual(document);
    expect(editorIssue({ nodeId: one.id + "__notify", code: "FIELD_INVALID", message: "", path: "nodes[1]" }, two.definition, report)?.nodeId).toBe("notify");
  });

  it("[TC-PDAUTO-703] inserts calls on lines, respects cleanup constraints and checks approvers inside", () => {
    const end = addNode(setBlock(document, report), "delay", { position, after: "start" });
    const inserted = insertBetween(end.definition, end.definition.edges[0]!.id, BLOCK_CALL, undefined, report)!;
    expect(inserted.definition.edges).toMatchObject([{ from: "start", to: inserted.id }, { from: inserted.id, to: end.id, when: "done" }]);
    const valid = { ...inserted.definition, nodes: inserted.definition.nodes.map((node) => {
      if (node.type === BLOCK_CALL) return { ...node, config: { ...node.config, inputs: { why: "Hello" } } };
      if (node.type === "delay") return { ...node, config: { ms: 1_000 } };
      return node;
    }) };
    expect(parseWorkflow(valid)).toMatchObject({ ok: true, source: valid });
    expect(availableBlocks([report], ["delay"])).toEqual([]);
    const approvals = { ...document, blocks: [{ nodes: [{ type: "approval", config: { approvers: ["past", "member"] } }] }] };
    expect(namesApprovers(approvals)).toBe(true);
    expect(leftApprovers(approvals, [{ id: "member", name: "Member" }])).toEqual(["past"]);
    expect(withoutApprovers(approvals, ["past"]).blocks[0]?.nodes[0]?.config.approvers).toEqual(["member"]);
  });
});
