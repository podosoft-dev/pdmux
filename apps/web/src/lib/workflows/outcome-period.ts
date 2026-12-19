import { fmt } from "#lib/i18n/index.js";
import { formatElapsed, type ElapsedCopy } from "./run-model";
import type { WorkflowOutcomes } from "./types";

/** The periods the workflow list counts over, in days; the choice is remembered on this device. */
export const OUTCOME_PERIODS = [1, 7, 30] as const;
export type OutcomePeriodDays = (typeof OUTCOME_PERIODS)[number];
/** The period the list is read with when none is asked for, as the server's default. */
export const DEFAULT_PERIOD: OutcomePeriodDays = 7;
export const PERIOD_STORAGE_KEY = "pdmux.workflows.period";

/** A remembered or given period; anything that is not 1, 7 or 30 is the default. */
export function parsePeriod(value: unknown): OutcomePeriodDays {
  const days = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return OUTCOME_PERIODS.find((candidate) => candidate === days) ?? DEFAULT_PERIOD;
}

export function readPeriod(): OutcomePeriodDays {
  try {
    return parsePeriod(localStorage.getItem(PERIOD_STORAGE_KEY));
  } catch {
    return DEFAULT_PERIOD;
  }
}

export function writePeriod(days: OutcomePeriodDays): void {
  try {
    localStorage.setItem(PERIOD_STORAGE_KEY, String(days));
  } catch {
    // Not remembered; the choice still holds for this visit.
  }
}

/**
 * The numbers to draw for the chosen period: the ones read for it, else the list's own when the list was read
 * over it. ⚠ NEVER ANOTHER PERIOD'S NUMBERS UNDER THIS ONE'S NAME: while the new period is read, or when reading it
 * failed, the cell is empty.
 */
export function outcomesFor(period: OutcomePeriodDays, listed: WorkflowOutcomes | undefined, counted: WorkflowOutcomes | undefined): WorkflowOutcomes | undefined {
  if (counted?.days === period) return counted;
  return listed?.days === period ? listed : undefined;
}

/**
 * The row's second line: the typical time when a run ended succeeded, failed or handed over; "no run ended" when no
 * run ended at all, never a 0; nothing when only cancelled runs ended (they are counted on the first line and are
 * not in the typical time).
 */
export function typicalText(outcomes: WorkflowOutcomes, copy: { typical: string; noEnded: string }, elapsed: ElapsedCopy): string | null {
  if (outcomes.medianDurationMs !== null) return fmt(copy.typical, { time: formatElapsed(outcomes.medianDurationMs, elapsed) });
  const ended = outcomes.succeeded + outcomes.failed + outcomes.cancelled + outcomes.handedOver;
  return ended === 0 ? copy.noEnded : null;
}

/** What an AI is said to have cost, in US dollars: `$0.31` in every language, as the CLIs write it. Null when nothing reported a cost. */
export function judgeCostText(usd: number | null | undefined, locale: string): string | null {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  return new Intl.NumberFormat(locale, { style: "currency", currency: "USD", currencyDisplay: "narrowSymbol", minimumFractionDigits: 2, maximumFractionDigits: 4 }).format(usd);
}
