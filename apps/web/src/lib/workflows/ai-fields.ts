/**
 * Choosing an AI by name in the editor (docs/WORKFLOWS.md, "AIs"): the `ai` of a `session.pick`, and the `agent.start` that
 * starts whatever its pick chose, since it names no program.
 */
import { AI_FROM_MAX, AI_KEY_PATTERN, aiNamings, ancestorsOf, sessionNodeOf, type ProgramCaps, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { canChoose, programsOf, type AiRow } from "#lib/ais/ais.js";

export interface FollowedPick {
  /** The pick's node id. */
  step: string;
  /** The AIs and lists it may come to: the one it names, or those that a label or an answer chooses among. */
  names: string[];
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The pick whose AI this start could take; null where its pick names none, and for any other step. */
export function followedPick(definition: WorkflowDefinition, node: WorkflowNode): FollowedPick | null {
  if (node.type !== "agent.start") return null;
  const step = sessionNodeOf(definition, node);
  const pick = definition.nodes.find((one) => one.id === step && one.type === "session.pick");
  return step && pick && text(pick.config.ai) ? { step, names: aiNamings({ nodes: [pick] }).map(({ name }) => name) } : null;
}

/** The starts in this pick's session that name a program: whatever the pick chooses, they run their own. */
export function startsWithOwnProgram(definition: WorkflowDefinition, pickId: string): WorkflowNode[] {
  return definition.nodes.filter((node) => node.type === "agent.start" && text(node.config.program) !== "" && sessionNodeOf(definition, node) === pickId);
}

/** A start's config without a program of its own. ⚠ ITS MODEL AND ITS EFFORT GO TOO: they are the AI's (`START_AI_SETTING`). */
export function followingConfig(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).filter(([name]) => name !== "program" && name !== "model" && name !== "effort"));
}

/** The permission modes of a start that follows its pick: each one some AI it may get has. The others are passed over. */
export function followedModes(names: readonly string[], rows: readonly AiRow[], programs: readonly ProgramCaps[]): string[] {
  const modes = new Set(names.flatMap((name) => programsOf(name, rows, programs)).flatMap(({ permissions }) => permissions));
  return programs.flatMap(({ permissions }) => permissions).filter((mode, index, all) => modes.has(mode) && all.indexOf(mode) === index);
}

/** What is wrong with a name a step holds, where the AIs are known. `null` rows: they could not be read, and nothing is claimed. */
export function aiProblem(name: string, rows: readonly AiRow[] | null): "unread" | "unknown" | "off" | null {
  // One that an earlier step answers is known when the run gets there.
  if (name === "" || name.includes("{{")) return null;
  if (rows === null) return "unread";
  const row = rows.find(({ key }) => key === name);
  if (!row) return "unknown";
  return canChoose(row, rows) ? null : "off";
}

/** An AI for an issue's label (`aiByLabel`); the label is empty in a plain list of names (`aiFrom`). */
export interface LabelledAi {
  label: string;
  ai: string;
}

/** The rows of `aiByLabel`, or of `aiFrom`, as written. */
export function aiPairsOf(value: unknown): LabelledAi[] {
  if (!Array.isArray(value)) return [];
  return value.map((one: unknown) => {
    const pair = typeof one === "object" && one !== null ? (one as Record<string, unknown>) : { ai: one };
    return { label: text(pair.label), ai: text(pair.ai) };
  });
}

/** The steps of these types that run before `node`: whose issue has the labels, or which pick to differ from. */
export function stepsBefore(definition: WorkflowDefinition, node: WorkflowNode, types: readonly string[]): string[] {
  const before = ancestorsOf(definition, node.id);
  return definition.nodes.filter(({ id, type }) => types.includes(type) && before.has(id)).map(({ id }) => id);
}

export interface AnsweredAi {
  /** The judge's step. */
  step: string;
  /** What `ai` holds then. */
  value: string;
  /** Its answers that can be an AI's name: what `aiFrom` starts with. */
  names: string[];
}

/** The judges before `node` whose answers can name an AI: the answer's id is the name. */
export function answeredAis(definition: WorkflowDefinition, node: WorkflowNode): AnsweredAi[] {
  return stepsBefore(definition, node, ["agent.judge"]).flatMap((step) => {
    const choices = definition.nodes.find(({ id }) => id === step)?.config.choices;
    const names = (Array.isArray(choices) ? choices : []).map((choice: unknown) => text((choice as { id?: unknown } | null)?.id)).filter((id) => AI_KEY_PATTERN.test(id));
    return names.length === 0 ? [] : [{ step, value: `{{ nodes.${step}.output.choice }}`, names: names.slice(0, AI_FROM_MAX) }];
  });
}

/** Whether what the step reads can go to another company than the one that has judged so far: some AI it may get runs another program. */
export function mayLeaveClaude(names: readonly string[], rows: readonly AiRow[] | null, programs: readonly ProgramCaps[]): boolean {
  return rows === null || names.some((name) => !rows.some(({ key }) => key === name) || programsOf(name, rows, programs).some(({ id }) => id !== "claude"));
}
