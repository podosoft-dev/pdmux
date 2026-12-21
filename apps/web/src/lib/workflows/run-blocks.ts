import { workflowBlockStepId, type WorkflowDefinition } from "@pdmux/core";
import type { TimelineEvent } from "./run-changes";

interface BlockRows {
  call: string;
  name: string;
  number: number;
  pass: number;
  first: string;
  count: number;
}

/**
 * Keep the log in time order, including a person's changes between two steps of a call.
 * Match only ids made by the pinned version's calls. An ordinary node id may contain "__".
 * Each pass gets its own switch, on the first row still inside the timeline limit.
 */
export function blockRows(source: WorkflowDefinition | null, entries: readonly TimelineEvent[]): Map<string, BlockRows> {
  const byStep = new Map<string, BlockRows>();
  if (!source?.blocks?.length) return byStep;
  const blocks = new Map(source.blocks.map((block) => [block.id, block]));
  const byNode = new Map<string, Pick<BlockRows, "call" | "name" | "number">>();
  let number = 0;
  for (const node of source.nodes) {
    if (node.type !== "block.call" || typeof node.config.block !== "string") continue;
    const block = blocks.get(node.config.block);
    if (!block) continue;
    const call = { call: node.id, name: node.name || block.name || node.id, number: ++number };
    for (const inner of block.nodes) byNode.set(workflowBlockStepId(node.id, inner.id), call);
  }
  const groups = new Map<string, BlockRows>();
  for (const event of entries) {
    if (event.kind !== "step") continue;
    const { id, nodeId, pass = 0 } = event.step;
    const call = byNode.get(nodeId);
    if (!call) continue;
    const key = `${call.call}:${pass}`;
    const group = groups.get(key) ?? { ...call, pass, first: id, count: 0 };
    group.count++;
    groups.set(key, group);
    byStep.set(id, group);
  }
  return byStep;
}
