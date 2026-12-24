/** What is said for the codes of an AI CLI install, chosen by code and never by the server's text. */
import { ApiError } from "@podosoft/podokit-api-client";
import type { AiCliField, AiCliHostView } from "@pdmux/core";
import { errorCode } from "#lib/dashboard/api.js";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { standings, standingTone } from "./standing";

export function aiCliWords(code: string, t: Messages): string {
  return (t.aiCliInstalls.errors as Record<string, string>)[code] ?? t.aiCliInstalls.errors.other;
}

export const aiCliFailure = (cause: unknown, t: Messages): string => aiCliWords(errorCode(cause), t);

/** The server's judgement of each field, for the form that sent them. */
export function refusedFields(cause: unknown): Partial<Record<AiCliField, string>> {
  const details = cause instanceof ApiError && cause.code === "AI_CLI_INVALID" ? cause.details : undefined;
  const problems = typeof details === "object" && details !== null ? (details as { problems?: unknown }).problems : undefined;
  if (!Array.isArray(problems)) return {};
  return Object.fromEntries((problems as { field: AiCliField; code: string }[]).map(({ field, code }) => [field, code]));
}

/** How a CLI stands on its hosts, in a line: all installed, or what is not. */
export function summaryOf(hosts: readonly AiCliHostView[], t: Messages): { text: string; tone: string }[] {
  const { summary, states } = t.aiCliInstalls;
  const all = standings(hosts);
  if (all.length === 0) return [{ text: summary.none, tone: "text-muted-foreground" }];
  if (all.length === 1 && all[0]?.standing === "installed") return [{ text: fmt(summary.installed, { count: hosts.length }), tone: "text-foreground" }];
  return all.filter(({ standing }) => standing !== "installed").map(({ standing, count }, index) => ({
    text: fmt(index === 0 && count < hosts.length ? summary.of : summary.more, { state: states[standing], count, total: hosts.length }),
    tone: standingTone(standing),
  }));
}
