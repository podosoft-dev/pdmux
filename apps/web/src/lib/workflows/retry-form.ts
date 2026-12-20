/**
 * The "Timeouts and errors" part of a step as the editor's form reads and writes it.
 *
 * ⚠ `retry` HOLDS TWO SETTINGS THAT DO NOT NEED EACH OTHER: trying a failed step again (`attempts`, `delayMs`), and
 * looking again at a command that says it is not ready (`pending`). Clearing one never takes the other away, and a step
 * that has only `pending` shows no number of attempts, rather than the word "undefined".
 */
import { EXEC_EXIT_CODES_MAX, EXEC_EXIT_MAX, EXEC_PENDING_EVERY_SEC, EXEC_PENDING_LIMIT_MINUTES, type ExecPending, type WorkflowNode } from "@pdmux/core";

/** The limits of `retry.pending` a save holds it to. */
export const PENDING_LIMITS = {
  exitCodes: { most: EXEC_EXIT_CODES_MAX, min: 1, max: EXEC_EXIT_MAX },
  everySec: EXEC_PENDING_EVERY_SEC,
  limitMinutes: EXEC_PENDING_LIMIT_MINUTES,
} as const;

/** The delay a step gets with its first number of attempts. */
const RETRY_DELAY_MS = 5_000;

/** What `retry` may hold, every part of it apart from the others. */
type RetryParts = Partial<NonNullable<WorkflowNode["retry"]>>;

/** The step with these parts of `retry`, and without the key when none is left. */
function withRetry(node: WorkflowNode, parts: RetryParts): WorkflowNode {
  const { retry: _retry, ...rest } = node;
  return Object.keys(parts).length === 0 ? rest : { ...rest, retry: parts as NonNullable<WorkflowNode["retry"]> };
}

/** `retry.pending` as a draft holds it: any part may be missing or wrong while a person types. */
type PendingDraft = { [part in keyof ExecPending]?: unknown };

/** A step's `retry.pending`, or null when it has none. */
export function pendingOf(node: Pick<WorkflowNode, "retry">): PendingDraft | null {
  const pending: unknown = node.retry?.pending;
  return typeof pending === "object" && pending !== null && !Array.isArray(pending) ? pending : null;
}

/** The step with `retry.pending` as given, or without it; a `retry` with nothing left in it goes too. */
export function withPending(node: WorkflowNode, pending: PendingDraft | null): WorkflowNode {
  const { pending: _pending, ...others }: RetryParts = node.retry ?? {};
  // What a person is still typing is kept as it stands: a save says what is wrong with it.
  return withRetry(node, pending === null ? others : { ...others, pending: pending as ExecPending });
}

/** The two boxes as they stand; empty where the step has no such number. */
export function retryShown(node: Pick<WorkflowNode, "retry">): { attempts: string; delayMs: string } {
  const { attempts, delayMs }: RetryParts = node.retry ?? {};
  return { attempts: attempts === undefined ? "" : String(attempts), delayMs: delayMs === undefined ? "" : String(delayMs) };
}

/** The step after a person typed into one of the two boxes. No number of attempts means no delay either. */
export function withRetryPart(node: WorkflowNode, part: "attempts" | "delayMs", raw: string): WorkflowNode {
  const { attempts, delayMs, ...others }: RetryParts = node.retry ?? {};
  if (part === "attempts") return withRetry(node, raw === "" ? others : { ...others, attempts: Number(raw), delayMs: delayMs ?? RETRY_DELAY_MS });
  return withRetry(node, { ...others, ...(attempts === undefined ? {} : { attempts }), delayMs: raw === "" ? 0 : Number(raw) });
}

/** The boxes of `retry.pending` as they stand, for a step that has it. */
export function pendingShown(node: Pick<WorkflowNode, "retry">): { exitCodes: string; everySec: string; limitMinutes: string } | null {
  const pending = pendingOf(node);
  if (!pending) return null;
  const shown = (value: unknown): string => (value === undefined || value === null ? "" : String(value));
  return { exitCodes: Array.isArray(pending.exitCodes) ? pending.exitCodes.map(shown).join(", ") : shown(pending.exitCodes), everySec: shown(pending.everySec), limitMinutes: shown(pending.limitMinutes) };
}

/** What a step gets when a person switches the waiting on. Which exit code means "not ready" only the author knows. */
export const PENDING_START = { exitCodes: [], everySec: 60, limitMinutes: 60 } as const;

/**
 * The step after a person typed into one of the boxes. What is not a number stays as it was typed, so that it is shown,
 * said to be wrong and refused by a save, rather than dropped without a word.
 */
export function withPendingPart(node: WorkflowNode, part: keyof ExecPending, raw: string): WorkflowNode {
  const { [part]: _part, ...others } = pendingOf(node) ?? {};
  const read = (text: string): number | string => (/^-?\d+(?:\.\d+)?$/u.test(text) ? Number(text) : text);
  if (part === "exitCodes") return withPending(node, { ...others, exitCodes: raw.split(/[\s,]+/u).filter(Boolean).map(read) });
  return withPending(node, raw.trim() === "" ? others : { ...others, [part]: read(raw.trim()) });
}

/** The parts that are missing or past their limits, which the form says before a save does. */
export function pendingProblems(node: Pick<WorkflowNode, "retry">): Set<keyof ExecPending> {
  const pending = pendingOf(node);
  const bad = new Set<keyof ExecPending>();
  if (!pending) return bad;
  const within = (value: unknown, { min, max }: { min: number; max: number }): boolean => typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
  const codes = Array.isArray(pending.exitCodes) ? (pending.exitCodes as unknown[]) : [];
  if (codes.length === 0 || codes.length > PENDING_LIMITS.exitCodes.most || !codes.every((code) => within(code, PENDING_LIMITS.exitCodes))) bad.add("exitCodes");
  if (!within(pending.everySec, PENDING_LIMITS.everySec)) bad.add("everySec");
  if (!within(pending.limitMinutes, PENDING_LIMITS.limitMinutes)) bad.add("limitMinutes");
  return bad;
}
