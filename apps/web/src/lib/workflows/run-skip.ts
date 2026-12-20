/**
 * What the dialog that skips a step asks: which way the run goes on, where each way leads, and which ways are not a
 * skip's to take.
 *
 * ⚠ NO WAY IS CHOSEN FOR A PERSON WHERE ONE HAS TO BE. A step without a line for success would go nowhere, and the API
 * refuses it; the dialog waits for an answer instead of putting one first. ⚠ AN APPROVAL IS NEVER ANSWERED BY A SKIP:
 * an approval, and a repeat group that holds one, can only be passed over as if they had succeeded. Their other lines are
 * shown with the reason, and where there is no line for success they cannot be skipped. Which ways there are is the
 * server's own rule (`skipWays`).
 */
import { effectiveEdges, isAgainEdge, skipWays, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { edgeConditionLabel } from "./node-form";

type Copy = Messages["workflows"];

/** One way on, as a row of the dialog. */
export interface SkipWay {
  /** What is sent; null for the line for success, which needs no name. */
  branch: string | null;
  label: string;
  /** Where it leads, by the names of the steps. */
  to: string;
}

export interface SkipQuestion {
  /** The ways a person may choose, the line for success first when there is one. Empty when there is nothing to ask. */
  ways: SkipWay[];
  /** The ways that are an approval's to choose. */
  closed: SkipWay[];
  /** Nothing is chosen yet, and the step cannot be skipped until something is. */
  required: boolean;
  /** The step cannot be skipped at all. */
  blocked: boolean;
  /** Why ways are closed, or why nothing can be done here. */
  reason: string | null;
}

const NOTHING_TO_ASK: SkipQuestion = { ways: [], closed: [], required: false, blocked: false, reason: null };

/** Where the lines for `when` lead: the step's own, or those of the repeat group that takes the branch on. */
function leadsTo(definition: WorkflowDefinition, node: WorkflowNode, when: string, titleOf: (nodeId: string) => string, copy: Copy): string {
  const words = copy.runView.skipWays;
  const edges = effectiveEdges(definition);
  const own = edges.filter((edge) => edge.from === node.id && edge.when === when);
  const lines = own.length > 0 ? own : edges.filter((edge) => edge.from === node.group && edge.when === when);
  if (lines.length === 0) return words.end;
  return fmt(words.to, { steps: lines.map((edge) => (isAgainEdge(definition, edge) ? words.again : titleOf(edge.to))).join(", ") });
}

export function skipQuestion(
  definition: WorkflowDefinition | null,
  nodeId: string | null,
  words: { titleOf: (nodeId: string) => string; copy: Copy; locale: string },
): SkipQuestion {
  const node = definition?.nodes.find((candidate) => candidate.id === nodeId);
  if (!definition || !node) return NOTHING_TO_ASK;
  const { titleOf, copy, locale } = words;
  const said = copy.runView.skipWays;
  const { branches, required, approval } = skipWays(definition, node);
  if (approval !== null && required) {
    return { ...NOTHING_TO_ASK, blocked: true, reason: approval === node.id ? said.approvalStep : fmt(said.approvalOnly, { approval: titleOf(approval) }) };
  }
  const labelOf = (when: string): string => (when === "failure" ? said.failed : edgeConditionLabel(node, when, copy, locale, definition));
  const way = (when: string): SkipWay => ({ branch: when, label: labelOf(when), to: leadsTo(definition, node, when, titleOf, copy) });
  // The line for success needs no name: it is the usual way.
  const named = branches.filter((when) => when !== "success");
  const closed = approval === null ? [] : [...new Set(effectiveEdges(definition).filter((edge) => edge.from === node.id && edge.when !== "success" && edge.when !== "failure").map((edge) => edge.when))].map(way);
  if (named.length === 0 && closed.length === 0) return NOTHING_TO_ASK;
  const usual: SkipWay[] = required ? [] : [{ branch: null, label: said.usual, to: leadsTo(definition, node, "success", titleOf, copy) }];
  return { ways: [...usual, ...named.map(way)], closed, required, blocked: false, reason: closed.length === 0 || approval === null ? null : fmt(said.approvalInside, { approval: titleOf(approval) }) };
}

/** Refusals that are about the way chosen: said in the dialog, which stays open to choose again. */
const ABOUT_THE_WAY: ReadonlySet<string> = new Set(["SKIP_BRANCH_REQUIRED", "SKIP_BRANCH_INVALID", "SKIP_DECIDES_APPROVAL", "APPROVAL_NEEDS_PERSON"]);

export function aboutTheWay(code: string): boolean {
  return ABOUT_THE_WAY.has(code);
}
