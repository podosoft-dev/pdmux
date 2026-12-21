import { edgeConditions, isAgainEdge, type WorkflowBlock, type WorkflowDefinition, type WorkflowIssue, type WorkflowNode } from "@pdmux/core";

export const BLOCK_CALL = "block.call";

/** The same canvas edits the body. It has no trigger, inherited defaults or further blocks. */
export function bodyOf(block: WorkflowBlock, document: WorkflowDefinition): WorkflowDefinition {
  return { schema: document.schema, name: block.name ?? block.id, nodes: block.nodes, edges: block.edges, inputs: [] };
}

export function callsIn(document: WorkflowDefinition, id: string): WorkflowNode[] {
  return document.nodes.filter((node) => node.type === BLOCK_CALL && node.config.block === id);
}

export function inputValues(node: WorkflowNode): Record<string, string> {
  const values = node.config.inputs;
  if (!values || typeof values !== "object") return {};
  return Object.fromEntries(Object.entries(values).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
}

export function callConfig(block: WorkflowBlock): Record<string, unknown> {
  return { block: block.id, inputs: Object.fromEntries(block.inputs.map((key) => [key, ""])) };
}

export function availableBlocks(blocks: readonly WorkflowBlock[], kinds: readonly string[] | null): readonly WorkflowBlock[] {
  if (!kinds) return blocks;
  return blocks.filter((block) => block.nodes.every((node) => kinds.includes(node.type)));
}

/** Never strand a call. When the signature changes, leave other values, including templates, alone. */
export function setBlock(document: WorkflowDefinition, block: WorkflowBlock): WorkflowDefinition {
  const previous = document.blocks?.find((candidate) => candidate.id === block.id);
  if (!previous) return { ...document, blocks: [...(document.blocks ?? []), block] };
  const blocks = document.blocks?.map((candidate) => candidate === previous ? block : candidate);
  if (previous.inputs === block.inputs) return { ...document, blocks };
  const nodes = document.nodes.map((node) => {
    if (node.type !== BLOCK_CALL || node.config.block !== block.id) return node;
    const before = inputValues(node);
    const inputs = Object.fromEntries(block.inputs.map((key) => [key, Object.hasOwn(before, key) ? before[key] : ""]));
    return { ...node, config: { ...node.config, inputs } };
  });
  return { ...document, blocks, nodes };
}

export function deleteBlock(document: WorkflowDefinition, id: string): WorkflowDefinition {
  if (callsIn(document, id).length) return document;
  const next = { ...document, blocks: document.blocks?.filter((block) => block.id !== id) };
  if (!next.blocks?.length) delete next.blocks;
  return next;
}

export function resultPorts({ nodes, edges }: WorkflowBlock): { node: WorkflowNode; when: string }[] {
  return nodes.filter((node) => !node.group).flatMap((node) =>
    edgeConditions(node, { nodes })
      .filter((when) => when !== "failure" && !edges.some((edge) => edge.from === node.id && edge.when === when))
      .map((when) => ({ node, when })),
  );
}

/** A new block with a straight path returns done at its end. Preserve named returns as the path grows. */
export function withBody(block: WorkflowBlock, { nodes, edges }: WorkflowDefinition): WorkflowBlock {
  const incoming = new Set(edges.filter((edge) => !isAgainEdge({ nodes }, edge)).map((edge) => edge.to));
  const starts = nodes.filter((node) => !node.group && !incoming.has(node.id));
  const entry = starts.find((node) => node.id === block.entry)?.id ?? starts[0]?.id ?? nodes[0]?.id ?? "";
  const next = { ...block, nodes, edges, entry };
  const ports = resultPorts(next);
  const canReturn = (from: string, branch: string): boolean => ports.some(({ node, when }) => node.id === from && when === branch);
  const exits = block.exits.flatMap((exit) => {
    if (canReturn(exit.from, exit.when)) return [exit];
    // Only an unambiguous extension can carry this result. A sibling or a join would change which path returns it.
    const added = edges.filter((edge) => edge.from === exit.from && edge.when === exit.when);
    const target = added[0]?.to;
    if (!target || added.length !== 1 || block.nodes.some((node) => node.id === target)) return [];
    if (edges.some((edge) => (edge.to === target && edge !== added[0]) || edge.from === target)) return [];
    return canReturn(target, "success") ? [{ from: target, when: "success", result: exit.result }] : [];
  });
  if (!block.nodes.length && nodes.length === 1 && canReturn(entry, "success")) {
    exits.push({ from: entry, when: "success", result: "done" });
  }
  return { ...next, exits };
}

export function withResult(block: WorkflowBlock, from: string, when: string, result: string): WorkflowBlock {
  const exits = block.exits.filter((exit) => exit.from !== from || exit.when !== when);
  if (result) exits.push({ from, when, result });
  return { ...block, exits };
}

/** Diagnostics from the expanded graph belong to the body on screen, and to the call outside it. */
export function editorIssue(issue: WorkflowIssue, document: WorkflowDefinition, block?: WorkflowBlock): WorkflowIssue | null {
  const call = document.nodes.find((node) => node.type === BLOCK_CALL && issue.nodeId?.startsWith(node.id + "__"));
  if (!block) return call ? { ...issue, nodeId: call.id } : issue;
  if (call && call.config.block === block.id) return { ...issue, nodeId: issue.nodeId?.split("__")[1] };
  const prefix = ["blocks[" + document.blocks?.indexOf(block) + "]", "blocks." + block.id].find((part) => issue.path === part || issue.path.startsWith(part + "."));
  return prefix ? { ...issue, path: issue.path.replace(prefix + ".", "") } : null;
}
