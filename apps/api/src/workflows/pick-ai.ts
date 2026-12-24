import {
  aiHosts, mayHaveProgram, sessionNodeOf, startAsksNothing,
  type AiHosts, type AiListSpec, type AiOne, type AiPassed, type AiPassReason, type AiPlan, type AiRecord, type AiTurn, type ProgramCaps, type WorkflowDefinition, type WorkflowNode,
} from "@pdmux/core";

import type { AccountUsage } from "./host-usage";
import type { HostInReach, HostSkipReason } from "./pick-look";

/**
 * A `session.pick` that chooses an AI by name (`ai`; `workflow-ais.ts` of `@pdmux/core`): what the engine asks for each AI in its turn,
 * and what the pick writes down of the one it took. A pick that names a program itself, or nothing, passes none of this.
 *
 * ⚠ THE STEPS AFTER THE PICK READ ITS OUTPUT, NOT THE SETTINGS: a run ends with the values it chose, whatever was changed since.
 */
export interface AiDirectory {
  /** Every AI and list the scope names (`WorkflowAisService.records`). */
  records(organizationId: string): Promise<AiRecord[]>;
}

/** The AI a pick took, as it was then. A type, not an interface: it is kept as plain JSON in the step's output. */
export type PickedAi = {
  id: string;
  name: string;
  /** The list that named it; absent when the step named the AI itself. */
  list?: string;
  label: string;
  program: string;
  /** Null: the program's own default. */
  model: string | null;
  effort: string | null;
  revision: number;
  /** Taken although the step asked for another program than an earlier one's (`aiOtherThan`): no other was left. */
  sameProgram: boolean;
  /** Whether anybody measured what its account had left on the host. ⚠ NOT KNOWN IS SAID, NOT GUESSED. */
  usage: "known" | "unknown";
  leftPct?: number;
};

export function pickedAi(ai: AiOne, list: string | null, leftPct: number | null, sameProgram = false): PickedAi {
  const { program, model = null, effort = null } = ai.spec;
  return {
    id: ai.id, name: ai.key, ...(list === null ? {} : { list }), label: ai.label, program, model, effort, revision: ai.revision, sameProgram,
    ...(leftPct === null ? { usage: "unknown" as const } : { usage: "known" as const, leftPct }),
  };
}

/** The AI in a pick's output; null for a pick that chose none. */
export function pickedAiOf(output: Record<string, unknown> | null | undefined): PickedAi | null {
  const ai = output?.ai as PickedAi | null | undefined;
  return ai && typeof ai === "object" && typeof ai.id === "string" && typeof ai.program === "string" ? ai : null;
}

export function passedOf(output: Record<string, unknown> | null | undefined): AiPassed[] {
  return Array.isArray(output?.aiPassed) ? (output.aiPassed as AiPassed[]) : [];
}

/** The AI of a step and why others were passed, to be carried onto what replaces its output. Nothing for a step that chose none. */
export function keptAi(output: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return { ...(output?.ai === undefined ? {} : { ai: output.ai }), ...(output?.aiPassed === undefined ? {} : { aiPassed: output.aiPassed }) };
}

/** The AIs of `plan` in their turn, those of the program `other` after all the rest (`same`): they are for when nothing else is left. */
export function turnsApart(plan: AiPlan, other: string | null): Array<{ turn: AiTurn; same: boolean }> {
  const turns = plan.turns.map((turn) => ({ turn, same: other !== null && turn.ai?.spec.program === other }));
  return [...turns.filter(({ same }) => !same), ...turns.filter(({ same }) => same)];
}

/** The pick `node` as if it named the program of `ai` itself, which all that it does with hosts and accounts goes by. */
export function withProgram<T extends WorkflowNode | undefined>(node: T, ai: { program: string } | null): T {
  return node && ai ? { ...node, config: { ...node.config, program: ai.program } } : node;
}

/** What the steps that start the AI chosen by the pick `node` have against one: a permission mode its program lacks, or a start that asks nothing where the workflow may not. */
export function unfitFor(definition: WorkflowDefinition, node: WorkflowNode, programs: readonly ProgramCaps[]): (ai: AiOne) => AiPassReason | null {
  const starts = definition.nodes.filter((one) => one.type === "agent.start" && one.config.program === undefined && sessionNodeOf(definition, one) === node.id);
  return ({ spec }) => {
    const caps = programs.find(({ id }) => id === spec.program);
    if (!caps?.startable || !caps.detects) return "no-host";
    const lacks = starts.some(({ config: { permissionMode: mode = "default" } }) =>
      (mode !== "default" && mode !== "cli" && !(caps.permissions as readonly unknown[]).includes(mode))
      || (definition.allowBypass !== true && startAsksNothing({ ...spec, permissionMode: mode }, programs)));
    return lacks ? "mode-unsupported" : null;
  };
}

const CLOSED_FOR: Readonly<Record<"used-up" | "resting", HostSkipReason>> = { "used-up": "used-up", resting: "ai-resting" };

/** Closes the hosts of `reach` where the AI with `program` may not be used now; why, when that is all of them, and whether one that is only away could use it (`away`). */
export function closeForAi(reach: readonly HostInReach[], program: string, by: { accounts: AccountUsage; lastKnown: () => AccountUsage; programsOf: (hostId: string) => string[] | null; minLeftPct: AiListSpec["minLeftPct"]; restingOn?: ReadonlySet<string> }): Omit<AiHosts, "closed"> {
  const isAway = ({ view }: HostInReach): boolean => view.enabled && !view.online && mayHaveProgram(by.programsOf(view.id), program);
  // What an account has left is said of hosts that are on. ⚠ OF ONE THAT IS AWAY THE LAST REPORT COUNTS HERE: used up then, it is not waited for.
  const last = reach.some(isAway) ? by.lastKnown() : null;
  const { why, closed, away } = aiHosts(reach.map(({ view, ...rest }) => ({
    hostId: view.id,
    // ⚠ A HOST THAT DOES NOT SAY WHICH PROGRAMS IT HAS MAY HAVE THIS ONE, as for any pick (`lookAt`).
    usable: view.enabled && view.online && mayHaveProgram(by.programsOf(view.id), program),
    away: isAway({ view, ...rest }),
    leftPct: (view.online ? by.accounts : last ?? by.accounts).leftOn(view.id)?.remainingPct ?? null,
  })), by.minLeftPct, by.restingOn);
  for (const host of reach) {
    const reason = closed.get(host.view.id);
    if (reason) host.reason = CLOSED_FOR[reason];
  }
  return { why, away };
}

/** Whether `closeForAi`, or the program it lacks, keeps the AI off this host. */
export function closedForAi(reach: readonly HostInReach[], hostId: string): boolean {
  const reason = reach.find(({ view }) => view.id === hostId)?.reason;
  return reason === "used-up" || reason === "ai-resting" || reason === "program-missing";
}
