/**
 * A trace as its panel reads it: the outputs a person types, the order the answer is shown in
 * (what could not be filled in comes first), a long text folded on whole characters, and the
 * marks the canvas draws the path with.
 *
 * Pure, so the rules are unit-tested without a browser. ⚠ A trace sends nothing, and nothing here
 * sends anything: the one request is `workflowsApi.trace`, which only reads.
 */
import { ApiError } from "@podosoft/podokit-api-client";
import { cutText, DISPATCH_TEXT_MAX, WORKFLOW_NODE_TYPES, inspectCaller, RUN_SUBJECT_KEY_MAX, RUN_SUBJECT_URL_MAX, textLength, type TraceGiven, type TraceNote, type TraceInput, type TraceResult, type TraceUnfilled, type TraceVisit, type WorkflowDefinition } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { NodeRunMark } from "./canvas-model";
import { notYetWords, stepSaid } from "./error-words";
import { edgeConditionLabel, fieldLabel, nodeTitle } from "./node-form";
import { valueLabel } from "./value-label";

type Copy = Messages["workflows"];

/** The longest text the panel shows before it folds it. */
export const TRACE_FOLD_CHARS = 280;

/** One "output given by hand" as the panel holds it: the step, how it ends and an output as typed. */
export interface GivenRow {
  key: number;
  nodeId: string;
  /** "" is the ordinary way: the output alone says what the step did. */
  branch: string;
  /** A JSON object as typed; "" is none. */
  outputText: string;
}

/** The outputs the rows describe, as the request carries them; or the first row that cannot be one. */
export function givenFromRows(rows: readonly GivenRow[]): { ok: true; given: TraceGiven[] } | { ok: false; row: number } {
  if (rows.length > 200) return { ok: false, row: 200 };
  const given: TraceGiven[] = [];
  for (const [index, row] of rows.entries()) {
    if (row.nodeId === "") return { ok: false, row: index };
    let output: Record<string, unknown> | undefined;
    if (row.outputText.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.outputText);
      } catch {
        return { ok: false, row: index };
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, row: index };
      output = parsed as Record<string, unknown>;
    }
    if (row.branch === "" && output === undefined) return { ok: false, row: index };
    given.push({ nodeId: row.nodeId, ...(row.branch === "" ? {} : { branch: row.branch }), ...(output === undefined ? {} : { output }) });
  }
  return { ok: true, given };
}

/** A JSON object as typed; "" is none. Anything else (a list, a number, text that is not JSON) is not one. */
export function jsonObjectFrom(text: string): { ok: true; value: Record<string, unknown> | undefined } | { ok: false } {
  if (text.trim() === "") return { ok: true, value: undefined };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false };
  return { ok: true, value: parsed as Record<string, unknown> };
}

export interface TraceRequestParts {
  definition: WorkflowDefinition;
  runId: string;
  rows: readonly GivenRow[];
  triggerText: string;
  inputsText: string;
  /** What the run would be about: `subject.key` and `subject.url`, in place of the past run's. */
  subject?: string;
  subjectUrl?: string;
  /** The switch: work out the conditions that match a pattern too. */
  patterns?: boolean;
}

export interface TraceRequestBody {
  definition: WorkflowDefinition;
  fromRunId?: string;
  outputs?: TraceGiven[];
  trigger?: Record<string, unknown>;
  inputs?: Record<string, unknown>;
  evaluatePatterns?: true;
  subject?: string;
  subjectUrl?: string;
}


/** Whether an address is one the server takes: a web page's, http or https in small letters, with no space in it. */
export function subjectUrlFits(text: string): boolean {
  if (textLength(text) > RUN_SUBJECT_URL_MAX || !/^https?:\/\/\S+$/u.test(text)) return false;
  return URL.canParse(text);
}

/**
 * The request as the panel sends it, checked first: a bad value is named by where it is, and a request past the bounds the
 * server holds (the same walk, `inspectCaller`) is refused here with a sentence and not sent to be refused there.
 */
export function traceRequestFrom(parts: TraceRequestParts): { ok: true; request: TraceRequestBody } | { ok: false; why: "outputs" | "trigger" | "inputs" | "subject" | "subjectUrl" | "size" } {
  const given = givenFromRows(parts.rows);
  if (!given.ok) return { ok: false, why: "outputs" };
  const trigger = jsonObjectFrom(parts.triggerText);
  if (!trigger.ok) return { ok: false, why: "trigger" };
  const inputs = jsonObjectFrom(parts.inputsText);
  if (!inputs.ok) return { ok: false, why: "inputs" };
  const subject = parts.subject?.trim() ?? "";
  if (textLength(subject) > RUN_SUBJECT_KEY_MAX) return { ok: false, why: "subject" };
  const subjectUrl = parts.subjectUrl?.trim() ?? "";
  if (subjectUrl !== "" && !subjectUrlFits(subjectUrl)) return { ok: false, why: "subjectUrl" };
  const request: TraceRequestBody = {
    definition: parts.definition,
    ...(parts.runId === "none" ? {} : { fromRunId: parts.runId }),
    outputs: given.given,
    ...(trigger.value === undefined ? {} : { trigger: trigger.value }),
    ...(inputs.value === undefined ? {} : { inputs: inputs.value }),
    ...(parts.patterns ? { evaluatePatterns: true as const } : {}),
    ...(subject === "" ? {} : { subject }),
    ...(subjectUrl === "" ? {} : { subjectUrl }),
  };
  if (!inspectCaller(request).ok) return { ok: false, why: "size" };
  return { ok: true, request };
}

/** A step's name where a person reads it: the name the canvas shows, never the id. A step that is not in the draft reads as its id. */
export function nodeNameOf(definition: Pick<WorkflowDefinition, "nodes">, id: string | null, copy: Copy): string {
  if (id === null) return "";
  const node = definition.nodes.find((candidate) => candidate.id === id);
  return node ? nodeTitle(node, copy) : id;
}

/** The ways a step can end that a person can give: each way an edge leaves it, and a failure, named as the canvas names them. */
export function branchChoices(definition: Pick<WorkflowDefinition, "nodes" | "edges">, nodeId: string, copy: Copy, locale: string): Array<{ value: string; label: string }> {
  const node = definition.nodes.find((candidate) => candidate.id === nodeId);
  const whens = new Set<string>();
  for (const edge of definition.edges) if (edge.from === nodeId) whens.add(edge.when);
  whens.add("failure");
  return [...whens].map((when) => ({ value: when, label: edgeConditionLabel(node, when, copy, locale, definition) }));
}

/** How a visit ended, under its title: the branch it took, as the canvas names the line of it, else the ordinary way. */
export function visitBranchText(definition: Pick<WorkflowDefinition, "nodes">, visit: Pick<TraceVisit, "nodeId" | "branch">, copy: Copy, locale: string): string {
  if (!visit.branch) return copy.trace.branchOrdinary;
  const node = definition.nodes.find((candidate) => candidate.id === visit.nodeId);
  return fmt(copy.trace.branch, { branch: edgeConditionLabel(node, visit.branch, copy, locale, definition) });
}

/** A text as the panel first shows it: whole characters up to the fold, and how many there are in all. */
export function folded(value: string, max = TRACE_FOLD_CHARS): { shown: string; total: number; cut: boolean } {
  const total = textLength(value);
  return total <= max ? { shown: value, total, cut: false } : { shown: cutText(value, max), total, cut: true };
}

/**
 * What the list of unfilled templates says over itself. A value that is missing for certain fails the real run as well,
 * and the end of the path says so: the same list must not call it no failure. One only the trace was not given is shown
 * as written; a text for a person that goes out with a dash says that beside its own line.
 * `fails` stands on the page; `help` explains the others, behind the hint beside the list's title.
 */
export function unfilledNotes(items: ReadonlyArray<Pick<TraceUnfilled, "fails" | "marked">>, copy: Copy): { fails: string | null; help: string | null } {
  const fails = items.some((item) => item.fails);
  const open = items.some((item) => !item.fails && !item.marked);
  return { fails: fails ? copy.trace.unfilledFails : null, help: open ? (fails ? copy.trace.unfilledRest : copy.trace.unfilledNote) : null };
}

/** The unfilled templates in the order a person fixes them: the first the run would meet first. */
export function unfilledFirst(result: Pick<TraceResult, "unfilled">): TraceUnfilled[] {
  return [...result.unfilled].sort((a, b) => a.visit - b.visit);
}

/** The node's name for the panel: its own name, else the name of its type, as the canvas shows it. */
export function visitTitle(visit: Pick<TraceVisit, "name" | "nodeId" | "type">, copy: Copy): string {
  return nodeTitle({ type: visit.type, ...(visit.name?.trim() ? { name: visit.name } : {}) }, copy);
}

/** The same setting names as on the canvas, keeping any path inside a value. */
export function traceFieldLabel(type: string, field: string, copy: Copy): string {
  if (field === "headers") return copy.trace.headers;
  if (field === "targets") return copy.trace.targets;
  const [name = "", ...tail] = field.split(".");
  return [fieldLabel(type, name, copy), ...tail].join(".");
}

/** Only fixed settings have a vocabulary. A rendered value belongs to the workflow. */
function inputText(type: string, input: TraceInput, copy: Copy): string {
  const { field, value } = input;
  if (input.kind !== "fixed") return value;
  // A trace includes the author's settings as JSON as well as its own description.
  if (field === "questions" && !value.startsWith("{") && (type === "agent.task" || type === "agent.wait")) return copy.trace.answersQuestions;
  const kind = WORKFLOW_NODE_TYPES[type]?.fields?.[field]?.kind;
  if (kind === "boolean" && (value === "true" || value === "false")) return value === "true" ? copy.trace.yes : copy.trace.no;
  if (kind !== "enum") return value;
  return valueLabel(field, value, copy);
}

/** Everything a visit could show, folded after localization. */
export function visitInputs(visit: Pick<TraceVisit, "inputs" | "type">, copy: Copy): Array<TraceInput & { shown: string; total: number; cut: boolean }> {
  // A trace can include waitBackground as both the configured value and the effective setting.
  const inputs = visit.inputs.filter((input, index, all) => input.field !== "waitBackground" || index === all.findIndex((other) => other.field === input.field && other.value === input.value));
  return inputs.map((input) => {
    const value = inputText(visit.type, input, copy);
    return { ...input, value, ...folded(value) };
  });
}

/**
 * What the canvas draws for the path: the last visit of each node as its status, and the word for where its output
 * came from where a run's card shows a time. A node the trace never reached has no mark: it is drawn faint.
 */
export function traceMarks(result: Pick<TraceResult, "visits">, copy: Copy): Map<string, NodeRunMark> {
  const marks = new Map<string, NodeRunMark>();
  for (const visit of result.visits) {
    marks.set(visit.nodeId, { status: visit.status, elapsed: copy.trace.source[visit.source] });
  }
  return marks;
}

/** The sentence that says where the trace ended and why. */
export function endSentence(result: Pick<TraceResult, "end" | "visits">, copy: Copy, nameOf: (id: string | null) => string = (id) => id ?? ""): string {
  const { end } = result;
  const node = nameOf(end.nodeId);
  const words = copy.trace.end;
  switch (end.kind) {
    // ⚠ NEVER A BARE "SUCCEEDED" WHEN A STEP WAS ASSUMED: the run succeeds if every assumed step ends the ordinary way, and that is all.
    case "succeeded": return result.visits.some((visit) => visit.source === "assumed") ? words["succeeded-if"] : words.succeeded;
    case "failed": return fmt(words.failed, { node });
    case "handed-over": return fmt(words["handed-over"], { node });
    case "visit-cap": return fmt(words["visit-cap"], { count: result.visits.length });
    case "time-cap": return words["time-cap"];
    case "unfollowable": return fmt(words.unfollowable, { node });
    case "too-large": return fmt(words["too-large"], { node });
    case "cannot-tell": return fmt(words[STOPPED_BY[end.code ?? ""] ?? "cannot-tell"], { node });
  }
}

/** The sentence for a path that stopped, by the code it stopped with; any other is a choice the trace was not given. */
const STOPPED_BY: Readonly<Record<string, "cannot-tell-pattern" | "cannot-tell-timeout" | "cannot-tell-busy">> = {
  PATTERN_NOT_RUN: "cannot-tell-pattern",
  PATTERN_TIMEOUT: "cannot-tell-timeout",
  PATTERN_BUSY: "cannot-tell-busy",
};

/**
 * The inputs the server would not start a run with, each with its reason; null when the refusal is about something else.
 * The trace is held to what a start is, so the reasons are the run dialog's.
 */
export function refusedInputs(cause: unknown, copy: Copy): string | null {
  if (!(cause instanceof ApiError) || cause.code !== "WORKFLOW_INVALID") return null;
  const details: unknown = cause.details;
  if (typeof details !== "object" || details === null || !("issues" in details) || !Array.isArray(details.issues)) return null;
  const words = copy.issues as Record<string, string>;
  const reasons: string[] = [];
  for (const issue of details.issues as unknown[]) {
    if (typeof issue !== "object" || issue === null || !("path" in issue) || typeof issue.path !== "string" || !issue.path.startsWith("inputs.")) return null;
    const code = "code" in issue && typeof issue.code === "string" ? issue.code : "";
    const why = code === "UNKNOWN_FIELD" ? copy.trace.inputUnknown : (words[code] ?? copy.issues.other);
    reasons.push(`${issue.path.slice("inputs.".length)}: ${why}`);
  }
  return reasons.length > 0 ? fmt(copy.trace.inputsRefused, { reasons: reasons.slice(0, 8).join(" ") }) : null;
}

/** Whether the answer rests on a step that was assumed to end the ordinary way: the panel says so once, as the premise. */
export function hasPremise(result: Pick<TraceResult, "visits">): boolean {
  return result.visits.some((visit) => visit.source === "assumed");
}

/**
 * Why a template could not be filled, in the reader's language. ⚠ From the code, never the server's `message` itself: that is
 * one English sentence for a tool with no catalogue, and it would show in a Korean screen. Only names are read out of it.
 */
export function unfilledSentence(item: Pick<TraceUnfilled, "code"> & Partial<Pick<TraceUnfilled, "fails" | "expression" | "marked" | "message">>, copy: Copy): string {
  const notYet = notYetWords(item.message ?? null, copy.runView.codes.TEMPLATE_MISSING_NOT_YET);
  if (notYet !== null) return notYet;
  if (item.marked) return copy.trace.unfilledWhy.MARKED;
  const words = copy.trace.unfilledWhy as Record<string, string>;
  // Known to be missing or empty, which a person settles in the inputs and not in an earlier step.
  if (item.fails && item.code === "TEMPLATE_MISSING" && item.expression?.startsWith("{{ inputs.")) return copy.trace.unfilledWhy.INPUT_MISSING;
  // Nothing is missing or misspelt: a run's own values exist once it starts.
  if (item.code === "TEMPLATE_MISSING" && item.expression?.startsWith("{{ run.")) return words["run-value"] ?? "";
  return words[item.code] ?? words.TEMPLATE_MISSING ?? "";
}

/** Why a step would fail, in the reader's language, from its code (and the one limit a code names). */
export function failureSentence(visit: Pick<TraceVisit, "code"> & Partial<Pick<TraceVisit, "source" | "message">>, copy: Copy): string {
  if (visit.source === "past-run" && visit.code && (Object.hasOwn(copy.runView.codes, visit.code) || Object.hasOwn(copy.runView.cleanup.codes, visit.code))) {
    const sentence = stepSaid({ code: visit.code, message: visit.message ?? null }, copy.runView.cleanup.codes, copy.runView.codes);
    if (sentence) return sentence;
  }
  const words = copy.trace.fails as Record<string, string>;
  const code = visit.code ?? "";
  const known = Object.hasOwn(words, code) ? words[code] : undefined;
  if (known !== undefined && code !== "other") return fmt(known, { max: DISPATCH_TEXT_MAX });
  return fmt(words.other ?? "", { code });
}

/** What a note says, in the reader's language, from its code and the node it is about. */
export function noteSentence(note: Pick<TraceNote, "code" | "nodeId">, copy: Copy, nameOf: (id: string | null) => string = (id) => id ?? ""): string {
  const words = copy.trace.noteText as Record<string, string>;
  return fmt(words[note.code] ?? "", { node: nameOf(note.nodeId) });
}

/** What an input a trace does not read says, in the reader's language; the input's own `value` is for a tool. */
export function placeholderSentence(input: Pick<TraceInput, "code" | "of" | "value">, copy: Copy, nameOf: (id: string | null) => string = (id) => id ?? ""): string {
  const words = copy.trace.placeholderText as Record<string, string>;
  const known = input.code ? words[input.code] : undefined;
  const name = input.code === "HOSTS_FROM_LOOK" ? nameOf(input.of ?? null) : (input.of ?? "");
  return known === undefined ? copy.trace.placeholder : fmt(known, { name });
}
