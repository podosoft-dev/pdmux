import { parseWorkflow, type WorkflowDefinition } from "@pdmux/core";

import { AppException } from "../common/app-exception";

/**
 * The graph that a saved version runs, including approvals and grants inside its calls.
 * An ordinary saved definition already is that graph. Keep the source for editing and export.
 */
export function savedGraph(source: WorkflowDefinition): WorkflowDefinition {
  if (!source.blocks?.length) return source;
  const parsed = parseWorkflow(source, { stored: true });
  if (!parsed.ok) throw new AppException("WORKFLOW_INVALID", "The stored workflow no longer parses", 500, parsed.issues);
  return parsed.definition;
}
