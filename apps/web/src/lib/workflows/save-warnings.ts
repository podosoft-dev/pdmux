import { aiWarnings, execRouteWarnings, outcomeNameLabel, type AiRecord, type AiWarning, type ExecRouteWarning, type WorkflowDefinition } from "@pdmux/core";

/** What a save tells and does not refuse. */
export type SaveWarning = ExecRouteWarning | AiWarning;

const ofAnAi = (warning: SaveWarning): warning is AiWarning => warning.code === "AI_UNKNOWN" || warning.code === "AI_STEP_UNSUPPORTED";

/**
 * The warnings the editor shows, of the draft. A command's outcomes are read from the graph a run follows (`expanded`).
 * The AIs are the scope's where they are known; where not, `saved` is what the server said of the saved version.
 */
export function editorWarnings(draft: WorkflowDefinition, expanded: WorkflowDefinition, ais: readonly AiRecord[] | null, saved: readonly SaveWarning[]): SaveWarning[] {
  return [...execRouteWarnings(expanded), ...(ais ? aiWarnings(draft, ais) : saved.filter(ofAnAi))];
}

/** The name a warning's sentence says: an AI's as written, an outcome by its label in `locale`. */
export function warningName(warning: SaveWarning, expanded: WorkflowDefinition, locale: string): string {
  if (ofAnAi(warning)) return warning.name;
  const node = expanded.nodes.find((candidate) => candidate.id === warning.nodeId);
  return outcomeNameLabel(node?.config, warning.name ?? "", locale);
}
