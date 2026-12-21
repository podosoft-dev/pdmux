/**
 * What a workflow knows of its issues, as words and rows: the issues tab and the issue's card on a run's page.
 * Pure, so that what a person reads is tested without a browser.
 *
 * ⚠ THE TRACKER IS THE TRUTH AND NOBODY WATCHES IT. A stage is the one the issue was last SEEN in, always said with when;
 * a stage, a run or a value that is not known is called unknown, never empty.
 */
import { cutText } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import type { Messages } from "#lib/i18n/messages.js";
import type { workflowsApi } from "./api";
import type { IssueMove, IssuePage, IssueRecord, IssueStageDefinition } from "./workflow-issues-contract";

type Copy = Messages["workflows"]["issueMemory"];
type Codes = Messages["workflows"]["runView"]["codes"];

/** A value longer than this is cut in the list of values, with a way to see all of it. */
export const VALUE_SHOWN = 160;

const record = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/**
 * Whether a definition deals with issues at all: a step that finds, reads, changes or moves one, a step that remembers
 * something about one, or stages and names written down for them.
 */
export function dealsWithIssues(definition: unknown): boolean {
  const read = record(definition);
  if (!read) return false;
  if (record(read.issues)) return true;
  const nodes = Array.isArray(read.nodes) ? (read.nodes as unknown[]) : [];
  const touchesIssue = (node: unknown): boolean => {
    const type = record(node)?.type;
    return typeof type === "string" && (type.startsWith("issue.") || type.startsWith("subject."));
  };
  if (nodes.some(touchesIssue)) return true;
  if (!Array.isArray(read.blocks)) return false;
  const calls = new Set(nodes.filter((node) => record(node)?.type === "block.call").map((node) => record(record(node)?.config)?.block));
  return read.blocks.some((block: unknown) => {
    const body = record(block);
    return body && calls.has(body.id) && Array.isArray(body.nodes) && body.nodes.some(touchesIssue);
  });
}

/** The stages the definition names, in its order; none when it names none or cannot be read. */
export function stagesOf(definition: unknown): IssueStageDefinition[] {
  const stages = record(record(definition)?.issues)?.stages;
  if (!Array.isArray(stages)) return [];
  return (stages as unknown[]).flatMap((entry) => {
    const stage = record(entry);
    if (!stage || typeof stage.id !== "string") return [];
    return [{ id: stage.id, label: typeof stage.label === "string" && stage.label ? stage.label : stage.id, peopleOnly: stage.peopleOnly === true }];
  });
}

/** A stage as its author named it. One the definition no longer names keeps its id: it is what was written down then. */
export function stageName(id: string, stages: readonly IssueStageDefinition[]): string {
  return stages.find((stage) => stage.id === id)?.label ?? id;
}

/** The remembered values in the order of their names, so a row does not move when one of them is written again. */
export function valuesOf(issue: IssueRecord): Array<{ name: string; value: string | null; written: { at: string; runId: string | null; runKept?: boolean } | null }> {
  return Object.keys(issue.state)
    .toSorted((one, two) => one.localeCompare(two))
    .map((name) => ({ name, value: issue.state[name] ?? null, written: issue.written?.[name] ?? null }));
}

/** A value for the list: cut by code point, and whether it was. */
export function shownValue(value: string, all: boolean): { text: string; cut: boolean } {
  if (all) return { text: value, cut: false };
  const text = cutText(value, VALUE_SHOWN);
  return { text, cut: text.length < value.length };
}

/**
 * Why the issues could not be read. `unsupported`: the API has no such route (an older server), which says nothing about
 * the workflow's issues. ⚠ A 404 is not "no issues", and the workflow's own 404 (`WORKFLOW_NOT_FOUND`) is not an older server.
 */
export function readProblem(cause: unknown): "unsupported" | "failed" {
  return cause instanceof ApiError && cause.statusCode === 404 && cause.code === "NOT_FOUND" ? "unsupported" : "failed";
}

/** How many pages a search for one exact key follows before it says that it does not know. */
const FIND_PAGES = 4;

/**
 * One issue by its exact key. The route searches part of a key, so `OPS-1` also brings `OPS-10` to `OPS-199`: the pages are
 * followed until the key itself comes. `unknown` when there was more than this looks through, which is not "nothing is
 * remembered" (`none`).
 */
export async function findIssue(read: (cursor: string | null) => Promise<IssuePage>, key: string): Promise<{ state: "found"; issue: IssueRecord } | { state: "none" | "unknown" }> {
  let cursor: string | null = null;
  for (let page = 0; page < FIND_PAGES; page += 1) {
    const answer: IssuePage = await read(cursor);
    const issue = answer.issues.find((one) => one.subject.key === key);
    if (issue) return { state: "found", issue };
    if (answer.cursor === null) return { state: "none" };
    cursor = answer.cursor;
  }
  return { state: "unknown" };
}

/** The same two stored records on a run and in a trace. Neither read contacts a tracker. */
export async function readIssueHistory(
  api: Pick<typeof workflowsApi, "issues" | "issueMoves">,
  workflowId: string,
  key: string,
): Promise<{ found: Awaited<ReturnType<typeof findIssue>>; moves: IssueMove[] | null }> {
  const [found, moves] = await Promise.all([
    findIssue((cursor) => api.issues(workflowId, { search: key, cursor }), key),
    api.issueMoves(workflowId, key).catch((cause: unknown) => {
      // Older servers can answer the issue search without keeping moves yet.
      if (readProblem(cause) === "unsupported") return null;
      throw cause;
    }),
  ]);
  return { found, moves };
}

/** A reason by its code, as a sentence; null when there is no code to tell. A code without a sentence is said to be unknown, never shown. */
export function reasonWords(code: string | null, copy: Copy, codes: Codes): string | null {
  if (!code) return null;
  return (copy.codes as Record<string, string>)[code] ?? (codes as Record<string, string>)[code] ?? copy.codeUnknown;
}

export interface MoveLine {
  id: string;
  /** Stage names; null where the record has none. */
  from: string | null;
  to: string | null;
  /** What moved it: a run took it, a run moved it, pdmux put it back, or it was moved outside. */
  why: string | null;
  /** Set when the issue did not get there, or nobody knows whether it did. */
  trouble: { kind: "refused" | "left" | "sending" | "unknown"; word: string; reason: string | null } | null;
  /** The assignee before and after, when the record changed it and this reader is told. */
  assignee: { from: string | null; to: string | null } | null;
  runId: string | null;
  runKept: boolean;
  at: string;
}

const KNOWN_KINDS: readonly string[] = ["claim", "move", "give-back", "seen"];

function troubleOf(move: IssueMove, copy: Copy, codes: Codes): MoveLine["trouble"] {
  if (move.status === "done") return null;
  const reason = reasonWords(move.code, copy, codes);
  if (move.status === "refused") return { kind: "refused", word: copy.moveStatus.refused, reason };
  if (move.status === "left") return { kind: "left", word: copy.moveStatus.left, reason: reason ?? copy.leftWhy };
  if (move.status === "sending") return { kind: "sending", word: copy.moveStatus.sending, reason };
  return { kind: "unknown", word: copy.moveStatus.unknown, reason };
}

/** The record of moves, the newest first. */
export function moveLines(moves: readonly IssueMove[], stages: readonly IssueStageDefinition[], copy: Copy, codes: Codes): MoveLine[] {
  return moves
    .toSorted((one, two) => two.createdAt.localeCompare(one.createdAt))
    .map((move) => {
      const changed = (move.assigneeBefore ?? null) !== (move.assigneeAfter ?? null);
      return {
        id: move.id,
        from: move.fromStage === null ? null : stageName(move.fromStage, stages),
        to: move.toStage === null ? null : stageName(move.toStage, stages),
        why: KNOWN_KINDS.includes(move.kind) ? copy.moveKind[move.kind as keyof Copy["moveKind"]] : null,
        trouble: troubleOf(move, copy, codes),
        assignee: changed ? { from: move.assigneeBefore ?? null, to: move.assigneeAfter ?? null } : null,
        runId: move.runId,
        runKept: move.runKept !== false,
        at: move.createdAt,
      };
    });
}

/** The ends of this workflow's runs about the issue, those that are not zero; null when no try is kept. */
export function triesParts(issue: IssueRecord): Array<{ status: "succeeded" | "failed" | "cancelled" | "handed-over"; count: number }> | null {
  const tries = issue.tries;
  if (!tries) return null;
  const ends = ["succeeded", "failed", "cancelled", "handed-over"] as const;
  return ends.flatMap((status) => (tries[status] > 0 ? [{ status, count: tries[status] }] : []));
}

/** The tab's own address: the list, or one issue of it. */
export function issuesAddress(workflowId: string, key: string | null = null): string {
  const asked = new URLSearchParams({ tab: "issues", ...(key === null ? {} : { issue: key }) });
  return `/workflows/${encodeURIComponent(workflowId)}?${asked}`;
}

/** What a run did to its issue that is worth asking the server about again: a step about an issue that ended, or the run's end. */
export function issueReadKey(run: { status: string; steps: ReadonlyArray<{ nodeType: string; status: string }> }): string {
  const ended = run.steps.filter((step) => step.nodeType.startsWith("issue.") && !["queued", "running", "waiting"].includes(step.status)).length;
  return `${run.status}:${ended}`;
}
