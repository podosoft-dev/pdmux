/**
 * The issue queue's settings about tries and age (`issue.find`'s `skip`), as the editor changes them: which endings the limit
 * counts, whether a change to the issue starts the count again, and whether only issues made since the switch-on are taken.
 */
import { ISSUE_CREATED_BEFORE_ENABLED, ISSUE_SKIP_COUNT_STATUSES, ISSUE_SKIP_LIMITS } from "@pdmux/core";
import type { SkipForm } from "./node-form";

/** The endings the limit counts, as the boxes show them: all of them when the block names none. */
export function countedStatuses(rule: SkipForm): readonly string[] {
  return rule.countStatuses ?? ISSUE_SKIP_COUNT_STATUSES;
}

/**
 * The block with one ending counted or not. All of them is the default and is not written; the last one cannot be taken out,
 * for a limit that counts nothing is no limit.
 */
export function withCounted(rule: SkipForm, status: string, counted: boolean): Record<string, unknown> {
  const { countStatuses: _before, ...rest } = rule;
  const now = countedStatuses(rule);
  const next = ISSUE_SKIP_COUNT_STATUSES.filter((each) => (each === status ? counted : now.includes(each)));
  if (next.length === 0) return { ...rule };
  return next.length === ISSUE_SKIP_COUNT_STATUSES.length ? rest : { ...rest, countStatuses: next };
}

/** The block with "start again when the issue changes" on, or taken out (off is the default). */
export function withReset(rule: SkipForm, on: boolean): Record<string, unknown> {
  const { resetOnChange: _before, ...rest } = rule;
  return on ? { ...rest, resetOnChange: true } : rest;
}

/** The block with "only issues made after the workflow was turned on", or taken out (any age is the default). */
export function withCreatedAfterEnabled(rule: SkipForm, on: boolean): Record<string, unknown> {
  const { createdBefore: _before, ...rest } = rule;
  return on ? { ...rest, createdBefore: ISSUE_CREATED_BEFORE_ENABLED } : rest;
}

/** Whether the editor warns that a bot's change can start the issue again at once: the cool-down is short or none. */
export function resetNeedsRest(rule: SkipForm): boolean {
  return rule.resetOnChange === true && (rule.cooldownMinutes ?? 0) < ISSUE_SKIP_LIMITS.resetCooldownAdvised;
}
