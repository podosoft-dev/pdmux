/**
 * The editor's part of letting a run choose its host (docs/WORKFLOWS.md §4.2): which session pick a look may name and which
 * look a judge may choose from, what counts as unclear, and a judge that changes over between answers written by hand and the
 * hosts of a look.
 *
 * ⚠ CHANGING OVER MOVES LINES. A judge's branches are its answers, so the lines that leave it hang on them. Nothing here takes
 * a line away that leads somewhere else: what cannot be carried over stays on the graph, where the save names it.
 */
import { ancestorsOf, approvalOptionLabel, edgeConditions, JUDGE_HOST_BRANCH, LOOK_UNCLEAR, type LookUnclear, type WorkflowDefinition, type WorkflowEdge, type WorkflowNode } from "@pdmux/core";
import { newEdgeId, replaceNode } from "./graph";

type Config = Record<string, unknown>;

/** Why a step cannot be named: it is on the wrong side of the one that would name it, or no line joins the two. */
export type StepRefusal = "before" | "after" | "apart";

export interface StepChoice {
  id: string;
  refusal: StepRefusal | null;
}

/** Those that may be chosen first, each in the workflow's own order. */
function usableFirst(choices: StepChoice[]): StepChoice[] {
  return [...choices.filter((choice) => choice.refusal === null), ...choices.filter((choice) => choice.refusal !== null)];
}

/** The session picks of the workflow for a look to name: it may name one that runs after it (the parser's `LOOK_PICK_INVALID`). */
export function pickChoices(definition: WorkflowDefinition, lookId: string): StepChoice[] {
  const before = ancestorsOf(definition, lookId);
  return usableFirst(definition.nodes.filter((node) => node.type === "session.pick").map(({ id }) => ({
    id,
    refusal: ancestorsOf(definition, id).has(lookId) ? null : before.has(id) ? "before" : "apart",
  })));
}

/** The looks of the workflow for a judge to choose from: one that runs before it (the parser's `JUDGE_CHOICES_FROM_INVALID`). */
export function lookChoices(definition: WorkflowDefinition, judgeId: string): StepChoice[] {
  const before = ancestorsOf(definition, judgeId);
  return usableFirst(definition.nodes.filter((node) => node.type === "session.look").map(({ id }) => ({
    id,
    refusal: before.has(id) ? null : ancestorsOf(definition, id).has(judgeId) ? "after" : "apart",
  })));
}

/** The reasons that count: every one where nothing is written, and none where the list is empty. */
export function unclearCounted(config: Config): LookUnclear[] {
  const written = config.unclearWhen;
  return Array.isArray(written) ? LOOK_UNCLEAR.filter((reason) => written.includes(reason)) : [...LOOK_UNCLEAR];
}

/**
 * `unclearWhen` after one reason is switched. All of them is written as nothing, which is what nothing means.
 * ⚠ NONE OF THEM IS WRITTEN AS AN EMPTY LIST: left out it would mean every one.
 */
export function unclearWith(config: Config, reason: LookUnclear, on: boolean): LookUnclear[] | undefined {
  const counted = new Set(unclearCounted(config));
  if (on) counted.add(reason);
  else counted.delete(reason);
  return counted.size === LOOK_UNCLEAR.length ? undefined : LOOK_UNCLEAR.filter((one) => counted.has(one));
}

/** Whether the pick a look names says no program: what an account has left is then never known, and the look never clear for it. */
export function looksWithoutProgram(definition: Pick<WorkflowDefinition, "nodes">, config: Config): boolean {
  const pick = definition.nodes.find((node) => node.id === config.pick && node.type === "session.pick");
  return pick !== undefined && pick.config.program === undefined && unclearCounted(config).includes("unknown");
}

/** What a judge had before it was asked about hosts, kept until the workflow is saved. */
export interface AnswersAside {
  config: Config;
  /** The lines that left it, as they were. */
  edges: WorkflowEdge[];
  /** Those of them that were taken out, since another one leads to the same step. */
  merged: string[];
  /** The order of its settings and of the workflow's lines, so that changing back leaves nothing to save. */
  order: { config: string[]; edges: string[] };
}

/** What a judge with answers of its own says about them, and one that chooses among hosts may not (`JUDGE_CHOICES_FROM_ALONE`). */
export const ANSWER_FIELDS = ["choices", "votes", "undecided"] as const;

/** Whether a judge chooses among the hosts of a look. */
export function choosesHost(config: Readonly<Config>): boolean {
  return config.choicesFrom !== undefined;
}

/** A line with another condition, marked as its step's main path or not. */
const hung = (edge: WorkflowEdge, when: string, main: true | undefined): WorkflowEdge => ({ id: edge.id, from: edge.from, to: edge.to, when, ...(main ? { main: true as const } : {}) });

/**
 * A judge asked about the hosts of `lookId` instead of its own answers. Every destination of the main answer (or the first)
 * moves to the host branch. Other answers merge only at shared destinations. A line that leads elsewhere stays.
 * `lines: false` where only the step itself can be changed (a run under way).
 */
export function askAboutHosts(definition: WorkflowDefinition, judgeId: string, lookId: string, lines = true): { definition: WorkflowDefinition; aside: AnswersAside } | null {
  const judge = definition.nodes.find((node) => node.id === judgeId);
  if (!judge) return null;
  const config: Config = { ...judge.config, choicesFrom: lookId };
  const kept: Config = {};
  for (const name of ANSWER_FIELDS) {
    if (judge.config[name] !== undefined) kept[name] = judge.config[name];
    delete config[name];
  }
  const edges = definition.edges.filter((edge) => edge.from === judgeId);
  const aside: AnswersAside = { config: kept, edges, merged: [], order: { config: Object.keys(judge.config), edges: definition.edges.map((edge) => edge.id) } };
  const next = replaceNode(definition, judgeId, { ...judge, config });
  if (!lines) return { definition: next, aside };

  const conditions = edgeConditions({ type: judge.type, config });
  const hanging = edges.filter((edge) => !conditions.includes(edge.when));
  const order = answerIds(judge.config.choices);
  const lead = edges.find((edge) => edge.when === JUDGE_HOST_BRANCH) ?? hanging.find((edge) => edge.main)
    ?? [...hanging].sort((left, right) => order.indexOf(left.when) - order.indexOf(right.when))[0];
  if (!lead) return { definition: next, aside };
  const carried = edges.filter((edge) => edge.when === lead.when);
  const destinations = new Set(carried.map((edge) => edge.to));
  const merged = hanging.filter((edge) => edge.when !== lead.when && destinations.has(edge.to));
  const main = merged.find((edge) => edge.main)?.to;
  const removed = new Set(merged.map((edge) => edge.id));
  aside.merged = [...removed];
  const moved = next.edges.filter((edge) => !removed.has(edge.id)).map((edge) =>
    edge.from === judgeId && edge.when === lead.when ? hung(edge, JUDGE_HOST_BRANCH, edge.to === main ? true : edge.main) : edge,
  );
  return { definition: { ...next, edges: moved }, aside };
}

function answerIds(choices: unknown): string[] {
  return (Array.isArray(choices) ? (choices as unknown[]) : []).flatMap((choice) => {
    const id = typeof choice === "object" && choice !== null ? (choice as { id?: unknown }).id : undefined;
    return typeof id === "string" ? [id] : [];
  });
}

/** The same settings, those of `order` first and in its order. */
function inOrderOf(order: readonly string[] = [], config: Config): Config {
  const names = [...order.filter((name) => Object.hasOwn(config, name)), ...Object.keys(config).filter((name) => !order.includes(name))];
  return Object.fromEntries(names.map((name) => [name, config[name]]));
}

/**
 * A judge asked about answers written by hand again: those it had before, with the lines on them, or `fresh` where it had none.
 * A line a person has changed or taken away meanwhile stays as they left it.
 */
export function askAboutAnswers(definition: WorkflowDefinition, judgeId: string, aside: AnswersAside | null, fresh: Config, lines = true): WorkflowDefinition {
  const judge = definition.nodes.find((node) => node.id === judgeId);
  if (!judge) return definition;
  const { choicesFrom: _choicesFrom, ...rest } = judge.config;
  const config = inOrderOf(aside?.order.config, { ...rest, ...(aside?.config.choices === undefined ? { choices: fresh.choices } : aside.config) });
  let next = replaceNode(definition, judgeId, { ...judge, config });
  if (!lines) return next;

  const was = new Map((aside?.edges ?? []).map((edge) => [edge.id, edge] as const));
  const conditions = edgeConditions({ type: judge.type, config });
  const first = answerIds(config.choices)[0];
  next = {
    ...next,
    edges: next.edges.map((edge) => {
      if (edge.from !== judgeId || conditions.includes(edge.when) || edge.when !== JUDGE_HOST_BRANCH) return edge;
      const before = was.get(edge.id);
      if (before) return { ...before, to: edge.to };
      return first === undefined ? edge : hung(edge, first, edge.main);
    }),
  };
  for (const id of aside?.merged ?? []) {
    const edge = was.get(id);
    if (!edge || !next.nodes.some((node) => node.id === edge.to)) continue;
    if (next.edges.some((one) => one.from === edge.from && one.to === edge.to && one.when === edge.when)) continue;
    const free = next.edges.some((one) => one.id === id) ? newEdgeId(next) : id;
    next = { ...next, edges: [...next.edges, { ...edge, id: free }] };
  }
  const order = aside?.order.edges ?? [];
  const at = (edge: WorkflowEdge): number => (order.includes(edge.id) ? order.indexOf(edge.id) : order.length);
  return { ...next, edges: [...next.edges].sort((left, right) => at(left) - at(right)) };
}

/** A line whose condition its step does not have (the parser's `EDGE_BAD_CONDITION`), with what the condition was called. */
export interface HangingLine {
  id: string;
  to: string;
  when: string;
}

/** The lines that leave `node` on a branch it no longer has; `aside` names the answers a judge had. */
export function hangingLines(definition: WorkflowDefinition, node: WorkflowNode, aside: AnswersAside | null, locale: string): HangingLine[] {
  const conditions = edgeConditions(node, definition);
  const answers = Array.isArray(aside?.config.choices) ? (aside.config.choices as unknown[]) : [];
  return definition.edges.filter((edge) => edge.from === node.id && !conditions.includes(edge.when)).map((edge) => {
    const answer = answers.find((one) => typeof one === "object" && one !== null && (one as { id?: unknown }).id === edge.when);
    return { id: edge.id, to: edge.to, when: (answer ? approvalOptionLabel(answer, locale).trim() : "") || edge.when };
  });
}

/** A step before a session pick whose output names a host, and the template that reads it. */
export interface HostSource {
  id: string;
  /** The host an AI chose, or what a command printed. */
  kind: "chosen" | "printed";
  value: string;
}

/** What `prefer` may read of the steps before the pick: the host an AI chose, or what a command printed. */
export function hostSources(definition: WorkflowDefinition, pickId: string): HostSource[] {
  const before = ancestorsOf(definition, pickId);
  return definition.nodes.filter((node) => before.has(node.id)).flatMap((node): HostSource[] => {
    if (node.type === "agent.judge" && choosesHost(node.config)) return [{ id: node.id, kind: "chosen", value: `{{ nodes.${node.id}.output.hostId }}` }];
    return node.type === "host.exec" ? [{ id: node.id, kind: "printed", value: `{{ nodes.${node.id}.output.stdout }}` }] : [];
  });
}

/** `prefer` with a source added on a line of its own; as it was when the source is already in it. */
export function withHostSource(prefer: unknown, source: HostSource): string {
  const written = typeof prefer === "string" ? prefer : "";
  if (written.includes(source.value)) return written;
  return written.trim() === "" ? source.value : `${written.replace(/\s+$/, "")}\n${source.value}`;
}
