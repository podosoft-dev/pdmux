import { isCost } from "./reported-cost";

/**
 * How the CLI behind an AI's answer was signed in, as the CLI says itself (`apiKeySource`), and what that comes to for a run.
 *
 * ⚠ "none" IS NOT "A SUBSCRIPTION". It says that no API key was used: a claude.ai login, a bearer token or a cloud provider can
 * stand behind it. So a run says with or without a key, and never that something was not billed.
 */

type Output = Record<string, unknown>;

/** The values Claude Code documents for `apiKeySource` (code.claude.com, read 2026-12-18). Any other text is not kept. */
export const API_KEY_SOURCES = ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key", "none"] as const;
export type ApiKeySource = (typeof API_KEY_SOURCES)[number];

/**
 * Several answers together. `none`: every one ran without an API key. `key`: every one with one. `mixed`: at least one with a key,
 * and at least one without or not known.
 */
export type JudgeApiKey = "none" | "key" | "mixed";

const isOutput = (value: unknown): value is Output => typeof value === "object" && value !== null && !Array.isArray(value);

export function apiKeySourceOf(value: unknown): ApiKeySource | null {
  return API_KEY_SOURCES.find((source) => source === value) ?? null;
}

/** What an answer says of its sign-in, to stand beside what it cost; nothing when it said nothing known. */
export function signInOutput(answer: unknown): { apiKeySource?: ApiKeySource } {
  const source = isOutput(answer) ? apiKeySourceOf(answer.apiKeySource) : null;
  return source ? { apiKeySource: source } : {};
}

/** One answer's part in a sum of them; null when it is not known how it was signed in. */
export function apiKeyOf(answer: unknown): JudgeApiKey | null {
  const { apiKeySource } = signInOutput(answer);
  return apiKeySource ? (apiKeySource === "none" ? "none" : "key") : null;
}

/** ⚠ ONE ANSWER NOBODY KNOWS OF TAKES "none" AWAY: "without an API key" is said only of answers that all said so. */
export function apiKeyTogether(parts: ReadonlyArray<JudgeApiKey | null>): JudgeApiKey | null {
  if (parts.some((part) => part === "key" || part === "mixed")) return parts.every((part) => part === "key") ? "key" : "mixed";
  return parts.length > 0 && parts.every((part) => part === "none") ? "none" : null;
}

/** A sum kept on a step's output (`earlierApiKey`, `judgeApiKey`), read back. */
export function keptApiKey(value: unknown): JudgeApiKey | null {
  return value === "none" || value === "key" || value === "mixed" ? value : null;
}

/** How each answer whose cost a judge step, or an earlier attempt at it, holds was signed in; null for one that is not known. */
export function signInsOf(held: unknown): Array<JudgeApiKey | null> {
  if (!isOutput(held)) return [];
  const votes = Array.isArray(held.votes) ? held.votes : [];
  // The answers of a judge that asks several times each say their own; beside them stands the one the step ended with, if it said.
  const own = isCost(held.costUsd) ? [...votes.map(apiKeyOf), ...(votes.length === 0 || signInOutput(held).apiKeySource ? [apiKeyOf(held)] : [])] : [];
  // Read by the engine and not yet by the step.
  return [...own, ...(isOutput(held.verdict) && isCost(held.verdict.costUsd) ? [apiKeyOf(held.verdict)] : [])];
}

/** An answer that cost something. Beside rules that answer without an AI, 0 is no report of one. */
const paid = (held: unknown): held is Output => isOutput(held) && isCost(held.costUsd) && held.costUsd > 0;

/** The same of a step whose questions an AI answered: their sum, where `answersCost` reads its cost, and an answer nobody read. */
export function answerSignIns(output: Output | null | undefined): Array<JudgeApiKey | null> {
  const sum = typeof output?.costUsd === "number" ? output : output?.desk;
  const unread = isOutput(output?.deskResult) ? output.deskResult.verdict : null;
  return [...(paid(sum) ? [keptApiKey(sum.judgeApiKey)] : []), ...(paid(unread) ? [apiKeyOf(unread)] : [])];
}

/** A sum of such answers (`costUsd`, `judgeApiKey`) with one more in it. */
export function withAnswer<T extends object>(sum: T, answer: { costUsd: number | null; apiKeySource?: ApiKeySource }): T & { costUsd: number } {
  const { judgeApiKey: before, ...rest } = sum as T & { costUsd?: unknown; judgeApiKey?: unknown };
  const judgeApiKey = apiKeyTogether([...(paid(sum) ? [keptApiKey(before)] : []), ...(paid(answer) ? [apiKeyOf(answer)] : [])]);
  const costUsd = (typeof rest.costUsd === "number" ? rest.costUsd : 0) + (answer.costUsd ?? 0);
  return { ...rest, costUsd, ...(judgeApiKey ? { judgeApiKey } : {}) } as T & { costUsd: number };
}
