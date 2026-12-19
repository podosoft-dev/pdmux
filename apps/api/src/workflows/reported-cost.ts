/** What something was reported to have cost, in US dollars: a CLI's own estimate at API prices, read off a step's output. */

/** Adds up what was reported; null when nothing was. */
export function sumCosts(costs: readonly unknown[]): number | null {
  const reported = costs.filter((cost): cost is number => typeof cost === "number");
  return reported.length > 0 ? reported.reduce((total, cost) => total + cost, 0) : null;
}

/** Whether a run's sum counts it. */
export const isCost = (cost: unknown): cost is number => typeof cost === "number" && Number.isFinite(cost) && cost >= 0;
