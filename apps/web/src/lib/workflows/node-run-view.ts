/**
 * Running one judge node by itself, as its panel reads it: a line for each value the node reads, filled from the past run that
 * was chosen, and the request with what a person changed.
 *
 * ⚠ ONLY WHAT WAS CHANGED IS SENT. The server takes the rest from the past run itself, so a value this page cannot show (a
 * webhook's body) or shows cut is not sent back in its place.
 */
import { nodeRunProblem, nodeRunReads, withInputDefaults, type TraceGiven, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { latestSteps } from "./run-model";
import type { WorkflowRunDetail, WorkflowRunView, WorkflowStepView } from "./types";

export { nodeRunProblem };

/** The workflow whose draft the panel edits, and how to hear that one of its runs moved (the shell's stream). */
export interface OpenWorkflow {
  id: string;
  onChanged(listener: () => void): () => void;
}

type Past = Pick<WorkflowRunDetail, "id" | "steps" | "inputs" | "subject">;

export interface NodeRunRow {
  /** The path, as the prompt writes it: `nodes.read.output.stdout`. */
  key: string;
  path: string[];
  /** The step whose output it is; null for an input, the trigger or the issue. */
  nodeId: string | null;
  /** The past run's value as text; "" when it has none. */
  from: string;
  /** The past run may have it, and this page is never told: a trigger's payload. */
  hidden: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function at(value: unknown, path: readonly string[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

const asText = (value: unknown): string => (value === undefined || value === null ? "" : typeof value === "string" ? value : JSON.stringify(value));

/** The past run's latest output of a step, if the run took it over as finished. */
function outputOf(past: Past | null, nodeId: string): Record<string, unknown> | null {
  const step: WorkflowStepView | undefined = past ? latestSteps(past.steps).get(nodeId) : undefined;
  return step && ["succeeded", "failed", "skipped"].includes(step.status) ? step.output : null;
}

/** What the past run, or with none the definition's defaults, has at `path`. */
function valueAt(definition: Pick<WorkflowDefinition, "inputs">, past: Past | null, path: readonly string[]): unknown {
  if (path[0] === "nodes") return at(outputOf(past, path[1] ?? ""), path.slice(3));
  if (path[0] === "inputs") return at(withInputDefaults(definition.inputs, past?.inputs ?? {}), path.slice(1));
  return path[0] === "subject" ? at(past?.subject, path.slice(1)) : undefined;
}

/** A line for each value the node reads, in the order its prompt does. What a run knows about itself (`run.*`) is not given by anybody. */
export function nodeRunRows(definition: Pick<WorkflowDefinition, "inputs">, node: Pick<WorkflowNode, "config">, past: Past | null): NodeRunRow[] {
  return nodeRunReads(node).filter((path) => path[0] !== "run").map((path) => ({
    key: path.join("."), path, nodeId: path[0] === "nodes" ? (path[1] ?? null) : null,
    from: asText(valueAt(definition, past, path)), hidden: path[0] === "trigger" && past !== null,
  }));
}

function withPath(base: unknown, path: readonly string[], value: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return value;
  if (Array.isArray(base) && /^\d+$/.test(head)) {
    const list: unknown[] = [...base];
    list[Number(head)] = withPath(base[Number(head)], rest, value);
    return list;
  }
  const record = isRecord(base) ? base : {};
  return { ...record, [head]: withPath(Object.hasOwn(record, head) ? record[head] : undefined, rest, value) };
}

/** What a person typed, as the kind the value had: a number typed over a number is a number. Text where nothing says otherwise. */
function typedAs(text: string, was: unknown): unknown {
  if (was === undefined || was === null || typeof was === "string") return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export interface NodeRunRequest {
  nodeId: string;
  definition?: WorkflowDefinition;
  fromRunId?: string;
  outputs?: TraceGiven[];
  inputs?: Record<string, unknown>;
  trigger?: Record<string, unknown>;
  subject?: string;
  subjectUrl?: string;
  hostId?: string;
}

/**
 * The request: the node, the draft when it is not what is saved, and the values typed (`typed`, by a row's key).
 * ⚠ A step's output is sent whole, the past run's with the change in it: what is given for a step replaces all of it.
 */
export function nodeRunRequest(parts: {
  definition: WorkflowDefinition; dirty: boolean; node: Pick<WorkflowNode, "id" | "config">; past: Past | null; typed: Readonly<Record<string, string>>; hostId: string;
}): NodeRunRequest {
  const { definition, past, typed } = parts;
  const changed = nodeRunRows(definition, parts.node, past).filter((row) => typed[row.key] !== undefined && typed[row.key] !== row.from);
  const outputs = new Map<string, unknown>();
  let inputs: unknown;
  let trigger: unknown;
  let subject: Record<string, unknown> | undefined;
  for (const row of changed) {
    const text = typed[row.key] ?? "";
    const value = typedAs(text, valueAt(definition, past, row.path));
    if (row.nodeId !== null) outputs.set(row.nodeId, withPath(outputs.get(row.nodeId) ?? outputOf(past, row.nodeId) ?? {}, row.path.slice(3), value));
    else if (row.path[0] === "inputs") {
      const kind = definition.inputs.find((input) => input.key === row.path[1])?.type;
      inputs = withPath(inputs, row.path.slice(1), kind === "number" || kind === "boolean" ? typedAs(text, 0) : text);
    } else if (row.path[0] === "trigger") trigger = withPath(trigger, row.path.slice(1), text);
    else if (row.path[0] === "subject") subject = { ...(subject ?? { key: past?.subject?.key, url: past?.subject?.url }), [row.path[1] ?? ""]: text };
  }
  const key = asText(subject?.key).trim();
  const url = asText(subject?.url).trim();
  return {
    nodeId: parts.node.id,
    ...(parts.dirty ? { definition } : {}),
    ...(past ? { fromRunId: past.id } : {}),
    ...(outputs.size > 0 ? { outputs: [...outputs].map(([nodeId, output]) => ({ nodeId, output: output as Record<string, unknown> })) } : {}),
    ...(inputs === undefined ? {} : { inputs: inputs as Record<string, unknown> }),
    ...(trigger === undefined ? {} : { trigger: trigger as Record<string, unknown> }),
    ...(key ? { subject: key, ...(url ? { subjectUrl: url } : {}) } : {}),
    ...(parts.hostId ? { hostId: parts.hostId } : {}),
  };
}

/** Whether the node works on a session's host, so that a person has to say where to ask. */
export function nodeRunNeedsHost(node: Pick<WorkflowNode, "config">): boolean {
  return typeof node.config.hostId !== "string" || node.config.hostId === "";
}

/** Whether the past run was a dry run whose issue files were removed when it ended: a prompt that names their folder finds nothing there. */
export function filesGone(past: Pick<WorkflowRunDetail, "steps"> | null): boolean {
  return past?.steps.some((step) => isRecord(step.output?.saved) && step.output.saved.temporary === true) ?? false;
}

/** Whether a step of a run of one node holds a value a person gave by hand, not one of another run. */
export function givenByHand(run: Pick<WorkflowRunView, "id" | "onlyNodeId">, step: Pick<WorkflowStepView, "carriedFromRunId">): boolean {
  return Boolean(run.onlyNodeId) && step.carriedFromRunId === run.id;
}
