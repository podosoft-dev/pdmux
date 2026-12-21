/**
 * An approval's facts and named approvers, as the web reads and edits them.
 *
 * Facts arrive filled (`ApprovalFact`, `value: null` when the template named nothing) on the
 * approvals list and on a waiting step's output; the card lists them under the message. The
 * editor edits the config's rows (`ApprovalFactSpec`) and the approvers a definition names, and
 * finds the ones who are no longer members before a save.
 */
import { APPROVAL_APPROVERS_MAX, APPROVAL_FACTS_MAX, approvalOptionLabel, type ApprovalFact } from "@pdmux/core";

/** One row of the card: the label in the reader's language, and the value or null for "not given". */
export interface FactRow {
  label: string;
  value: string | null;
}

/** A member who may be named as an approver, as the auth server's `organization/list-members` lists them (`workflowsApi.members`). */
export interface WorkflowMember {
  id: string;
  name: string;
}

/** A fact row as the editor edits it: what is typed, with the label's translations riding along. */
export interface FactEditRow {
  label: string;
  value: string;
  labels?: unknown;
}

type Steps = { nodes: ReadonlyArray<{ type: string; config: Record<string, unknown> }> };
type DefinitionLike = Steps & { blocks?: readonly Steps[] };

function allSteps(definition: DefinitionLike): Steps["nodes"] {
  return [...definition.nodes, ...(definition.blocks ?? []).flatMap((block) => block.nodes)];
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The facts an approval or its waiting step carries; anything not shaped like one is left out. */
export function factsOf(value: unknown): ApprovalFact[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): ApprovalFact[] => {
    const fact = record(item);
    if (!fact || typeof fact.label !== "string" || fact.label.length === 0) return [];
    if (fact.value !== null && typeof fact.value !== "string") return [];
    const labels = record(fact.labels);
    const own = labels ? Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
    return [{ label: fact.label, ...(Object.keys(own).length > 0 ? { labels: own } : {}), value: fact.value }];
  });
}

/**
 * The rows the card lists: each label in the reader's language, chosen the way an answer's label
 * is. A value that is empty once trimmed says as little as one that named nothing: "not given".
 */
export function factRows(facts: readonly ApprovalFact[], locale: string): FactRow[] {
  return facts.map((fact) => ({
    label: approvalOptionLabel({ id: fact.label, label: fact.label, ...(fact.labels ? { labels: fact.labels } : {}) }, locale),
    value: fact.value !== null && fact.value.trim().length > 0 ? fact.value : null,
  }));
}

/** The config's fact rows as typed, empty ones kept so a new row can be filled in. */
export function factEditRows(value: unknown): FactEditRow[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const fact = record(item) ?? {};
    return {
      label: typeof fact.label === "string" ? fact.label : "",
      value: typeof fact.value === "string" ? fact.value : "",
      ...(fact.labels !== undefined ? { labels: fact.labels } : {}),
    };
  });
}

/** The rows with one more empty row, unless there are already as many as an approval lists. */
export function withFactAdded(rows: readonly FactEditRow[]): FactEditRow[] {
  return rows.length >= APPROVAL_FACTS_MAX ? [...rows] : [...rows, { label: "", value: "" }];
}

/** The user ids a config names as approvers, each once, as written. */
export function approverIds(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0))] : [];
}

/** The ids with one more, unless it is already there or there are as many as an approval names. */
export function withApproverAdded(ids: readonly string[], id: string): string[] {
  return ids.includes(id) || ids.length >= APPROVAL_APPROVERS_MAX ? [...ids] : [...ids, id];
}

/** The approvers a definition names who are not among `members`, each once, in the order they are named. */
export function leftApprovers(definition: DefinitionLike, members: readonly WorkflowMember[]): string[] {
  const known = new Set(members.map((member) => member.id));
  const left = new Set<string>();
  for (const node of allSteps(definition)) {
    if (node.type !== "approval") continue;
    for (const id of approverIds(node.config.approvers)) if (!known.has(id)) left.add(id);
  }
  return [...left];
}

/** Whether any approval in the definition names an approver: only then is the member list worth reading before a save. */
export function namesApprovers(definition: DefinitionLike): boolean {
  return allSteps(definition).some((node) => node.type === "approval" && approverIds(node.config.approvers).length > 0);
}

/** The definition without these approvers; an approval left naming nobody loses the key. */
export function withoutApprovers<T extends DefinitionLike>(definition: T, ids: readonly string[]): T {
  const gone = new Set(ids);
  const nodes = definition.nodes.map((node) => {
    if (node.type !== "approval" || node.config.approvers === undefined) return node;
    const kept = approverIds(node.config.approvers).filter((id) => !gone.has(id));
    const config = { ...node.config };
    if (kept.length > 0) config.approvers = kept;
    else delete config.approvers;
    return { ...node, config };
  });
  return { ...definition, nodes, ...(definition.blocks ? { blocks: definition.blocks.map((block) => withoutApprovers(block, ids)) } : {}) };
}
