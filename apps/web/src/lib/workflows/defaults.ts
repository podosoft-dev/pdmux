/**
 * The workflow's default branches as the editor shows them: rows in its settings, the
 * branches each step inherits, and the ones a run really took.
 *
 * ⚠ WHAT A STEP INHERITS IS `inheritedEdges` FROM `@pdmux/core`, NOT A SECOND RULE. The
 * validator and the engine read the same function, so the mark on a card, the list in its
 * panel and the line a run view draws are the edges the run follows.
 */
import type { Messages } from "#lib/i18n/messages.js";
import { edgeConditionLabel, outcomeBranchLabel } from "./node-form";
import { stepStatesOf } from "./run-changes";
import type { WorkflowStepView } from "./types";
import {
  CLEANUP_ENTRY_TYPE,
  cleanupNodeIds,
  edgeConditions,
  followedEdges,
  HANDOFF_TYPE,
  inheritedEdges,
  isDefaultEdge,
  isTriggerType,
  type InheritedEdge,
  type WorkflowDefaults,
  type WorkflowDefinition,
  type WorkflowEdge,
  type WorkflowNode,
} from "@pdmux/core";

/** The scope of a row that names a default for every step; a node type never starts with `@`. */
export const ANY_SCOPE = "@any";

/** One default as the settings list it: for every step (`ANY_SCOPE`) or one node type, a branch and where it goes. */
export interface DefaultRow {
  scope: string;
  branch: string;
  target: string;
}

/** The rows of `defaults`: those for every step first, then each kind's, in the order written. */
export function defaultRows(defaults: WorkflowDefaults | undefined): DefaultRow[] {
  const rows: DefaultRow[] = [];
  for (const [branch, target] of Object.entries(defaults?.any ?? {})) rows.push({ scope: ANY_SCOPE, branch, target });
  for (const [scope, branches] of Object.entries(defaults?.kinds ?? {})) {
    for (const [branch, target] of Object.entries(branches)) rows.push({ scope, branch, target });
  }
  return rows;
}

/** The definition with its defaults made from `rows`; none left takes the field away. A later row for the same branch wins. */
export function withDefaultRows(definition: WorkflowDefinition, rows: readonly DefaultRow[]): WorkflowDefinition {
  const any: Record<string, string> = {};
  const kinds: Record<string, Record<string, string>> = {};
  for (const row of rows) {
    if (row.scope === ANY_SCOPE) any[row.branch] = row.target;
    else (kinds[row.scope] ??= {})[row.branch] = row.target;
  }
  const defaults: WorkflowDefaults = {
    ...(Object.keys(any).length > 0 ? { any } : {}),
    ...(Object.keys(kinds).length > 0 ? { kinds } : {}),
  };
  const next: WorkflowDefinition = { ...definition };
  if (defaults.any || defaults.kinds) next.defaults = defaults;
  else delete next.defaults;
  return next;
}

/** A step a default may name or apply to: of the main graph, not its trigger, the clean-up or a hand-over. */
function inheritingStep(node: WorkflowNode, cleanup: ReadonlySet<string>): boolean {
  // A step inside a repeat group takes none: what it leaves open, its group takes on.
  return !isTriggerType(node.type) && node.type !== CLEANUP_ENTRY_TYPE && node.type !== HANDOFF_TYPE && !cleanup.has(node.id) && node.group === undefined;
}

/** The kinds a row may name: those of the steps here that can inherit, and any a row already names. */
export function defaultScopes(definition: WorkflowDefinition): string[] {
  const cleanup = cleanupNodeIds(definition);
  const kinds = new Set(definition.nodes.filter((node) => inheritingStep(node, cleanup)).map((node) => node.type));
  for (const kind of Object.keys(definition.defaults?.kinds ?? {})) kinds.add(kind);
  return [ANY_SCOPE, ...kinds];
}

/**
 * The branches a row of `scope` may name, never success: those the steps here offer (any
 * step for `ANY_SCOPE`, else the kind's own and those its steps offer), failure always.
 */
export function defaultBranches(definition: WorkflowDefinition, scope: string): string[] {
  const cleanup = cleanupNodeIds(definition);
  const branches = new Set<string>(["failure"]);
  if (scope !== ANY_SCOPE) for (const branch of edgeConditions({ type: scope, config: {} })) branches.add(branch);
  for (const node of definition.nodes) {
    if (!inheritingStep(node, cleanup) || (scope !== ANY_SCOPE && node.type !== scope)) continue;
    for (const branch of edgeConditions(node, definition)) branches.add(branch);
  }
  branches.delete("success");
  return [...branches];
}

/**
 * A row's branch in words. A named outcome reads as its label in `locale` from whichever step of the scope ends with it
 * (`pushed` is one task's, not every task's), a repeat group's passed-on outcome too; anything else reads as the first step
 * of the kind that has it names it, and for every step as the catalogue does.
 */
export function defaultBranchLabel(definition: WorkflowDefinition, scope: string, branch: string, copy: Messages["workflows"], locale: string): string {
  const steps = definition.nodes.filter((node) => scope === ANY_SCOPE || node.type === scope);
  for (const step of steps) {
    const label = outcomeBranchLabel(step, branch, locale, definition);
    if (label !== null && label !== branch) return label;
  }
  const named = scope === ANY_SCOPE ? undefined : (steps.find((step) => edgeConditions(step, definition).includes(branch)) ?? steps[0]);
  return edgeConditionLabel(named, branch, copy, locale, definition);
}

/** The steps a default may go to: of the main graph, never the trigger or the clean-up. */
export function defaultTargets(definition: WorkflowDefinition): WorkflowNode[] {
  const cleanup = cleanupNodeIds(definition);
  return definition.nodes.filter((node) => !isTriggerType(node.type) && node.type !== CLEANUP_ENTRY_TYPE && !cleanup.has(node.id));
}

/**
 * A new row, with no target until a person picks one: the first scope (every step, then each
 * kind) with a branch no row names yet. Null when every branch of every scope has one.
 */
export function newDefaultRow(definition: WorkflowDefinition): DefaultRow | null {
  const rows = defaultRows(definition.defaults);
  for (const scope of defaultScopes(definition)) {
    const taken = new Set(rows.filter((row) => row.scope === scope).map((row) => row.branch));
    const branch = defaultBranches(definition, scope).find((candidate) => !taken.has(candidate));
    if (branch) return { scope, branch, target: "" };
  }
  return null;
}

/** What each step inherits, by step. */
export function inheritedByNode(definition: WorkflowDefinition): Map<string, InheritedEdge[]> {
  const out = new Map<string, InheritedEdge[]>();
  for (const edge of inheritedEdges(definition)) out.set(edge.from, [...(out.get(edge.from) ?? []), edge]);
  return out;
}

/** The default branches a run took, by its steps: the only inherited lines a run view draws. */
export function takenDefaults(definition: WorkflowDefinition, steps: readonly WorkflowStepView[]): WorkflowEdge[] {
  if (!definition.defaults) return [];
  return followedEdges(definition, stepStatesOf(steps)).filter(isDefaultEdge);
}
