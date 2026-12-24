/**
 * The AIs a scope names for its workflows and the lists of them (docs/CONTRACTS.md C9), as the settings, the workflow
 * editor and the template gallery read them, and what they say of one.
 */
import { AI_KEY_PATTERN, type AiListSpec, type AiSpec, type ProgramCaps } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { api } from "#lib/api.js";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";

interface AiRowCommon {
  id: string;
  key: string;
  label: string;
  enabled: boolean;
  revision: number;
  /** Nobody defines its program any more: no step can use it. */
  programMissing: boolean;
  workflowCount: number;
  /** How many runs use it now; 0 for a list. */
  inUse: number;
  resting: { everywhere: boolean; hosts: Array<{ hostId: string; why: string; until: string; runId: string | null }> } | null;
}
export type AiOneRow = AiRowCommon & { kind: "ai"; spec: AiSpec };
export type AiListRow = AiRowCommon & { kind: "list"; spec: AiListSpec };
export type AiRow = AiOneRow | AiListRow;

export interface AiUses {
  lists: string[];
  workflows: Array<{ id: string; name: string; enabled: boolean; steps: Array<{ nodeId: string; name: string; othersLeft: boolean }> }>;
}

type NewAi = { key: string; kind: "ai"; label: string; spec: AiSpec } | { key: string; kind: "list"; label: string; spec: AiListSpec };

const at = (key: string): string => `/ais/${encodeURIComponent(key)}`;

export const aisApi = {
  list: async (): Promise<AiRow[]> => (await api.get<{ ais: AiRow[] }>("/ais")).ais,
  uses: (key: string): Promise<AiUses> => api.get<AiUses>(`${at(key)}/uses`),
  create: (input: NewAi): Promise<{ ai: AiRow; uses: AiUses }> => api.post<{ ai: AiRow; uses: AiUses }>("/ais", input),
  /** `revision`: the one the change was made to; another one since is refused (`AI_CHANGED`). */
  update: (key: string, input: { revision: number; label?: string; spec?: AiSpec | AiListSpec; enabled?: boolean; confirm?: true }): Promise<{ ai: AiRow }> => api.put<{ ai: AiRow }>(at(key), input),
  remove: (key: string, confirm: boolean): Promise<{ key: string }> => api.del<{ key: string }>(`${at(key)}${confirm ? "?confirm=true" : ""}`),
  rested: (key: string): Promise<{ hosts: number }> => api.post<{ hosts: number }>(`${at(key)}/rested`, {}),
};

/** The scope's AIs for a page load; null when they could not be read, which is not the same as having none. */
export async function loadAis(fetch: typeof globalThis.fetch): Promise<AiRow[] | null> {
  try {
    const response = await fetch("/api/ais");
    return response.ok ? ((await response.json()) as { ais: AiRow[] }).ais : null;
  } catch {
    return null;
  }
}

/** What uses the AI, from the refusal that asks for a confirmation (`AI_IN_USE`); null for any other failure. */
export function usesOfRefusal(cause: unknown): AiUses | null {
  if (!(cause instanceof ApiError) || cause.code !== "AI_IN_USE") return null;
  const uses = (cause.details as { uses?: unknown } | undefined)?.uses as Partial<AiUses> | undefined;
  return Array.isArray(uses?.lists) && Array.isArray(uses.workflows) ? (uses as AiUses) : null;
}

/**
 * What a confirmation says of a workflow's steps: a line for each, or one for each name it may come to and that would have no AI
 * left. ⚠ THE ANSWER HAS A STEP ONCE FOR EVERY NAME IT GIVES, so its id alone tells no two rows apart.
 */
export function useLines(steps: AiUses["workflows"][number]["steps"], t: Messages): Array<{ key: string; words: string; left: boolean }> {
  const copy = t.ais.confirm;
  return [...new Set(steps.map(({ nodeId }) => nodeId))].flatMap((step): Array<{ key: string; words: string; left: boolean }> => {
    const names = steps.filter(({ nodeId }) => nodeId === step);
    const without = names.filter(({ othersLeft }) => !othersLeft);
    if (without.length === 0) return [{ key: step, words: fmt(copy.step, { step }), left: true }];
    if (names.length === 1) return [{ key: step, words: fmt(copy.stepLast, { step }), left: false }];
    return without.map(({ name }) => ({ key: `${step} ${name}`, words: fmt(copy.stepLastFor, { step, name }), left: false }));
  });
}

/** The fields the server refused, each with its code (`AI_INVALID`). A member's place in a list is the list's problem. */
export function refusedFields(cause: unknown): Record<string, string> {
  const problems = cause instanceof ApiError ? (cause.details as { problems?: unknown } | undefined)?.problems : null;
  if (!Array.isArray(problems)) return {};
  return Object.fromEntries((problems as Array<{ field?: unknown; code?: unknown }>).map(({ field, code }) => [String(field).replace(/\[\d+\]$/, ""), String(code)]).reverse());
}

/** A name for steps made from the name for people; empty when that has no letter a key may hold. */
export function keyFrom(label: string): string {
  const key = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 48).replace(/-+$/, "");
  return AI_KEY_PATTERN.test(key) ? key : "";
}

const programName = (id: string, programs: readonly ProgramCaps[]): string => programs.find((program) => program.id === id)?.label ?? id;

/** An AI's program, model and effort in one line. */
export function specLine(spec: AiSpec, programs: readonly ProgramCaps[], t: Messages): string {
  const levels = t.workflows.values.effort as Record<string, string>;
  const effort = spec.effort === undefined ? null : fmt(t.ais.effort, { effort: Object.hasOwn(levels, spec.effort) ? (levels[spec.effort] ?? spec.effort) : spec.effort });
  return [programName(spec.program, programs), spec.model, effort].filter(Boolean).join(", ");
}

/** How many runs use it, of how many may; null when none does and no limit is set. */
export function useLine(row: AiOneRow, t: Messages): string | null {
  const { maxConcurrent: max } = row.spec;
  if (max !== undefined) return fmt(t.ais.inUseOf, { count: row.inUse, max });
  return row.inUse > 0 ? fmt(t.ais.inUse, { count: row.inUse }) : null;
}

/**
 * Where an AI rests and for how long yet: the whole minutes until the last host may use it again, rounded up. Null when it does
 * not, or its time is over since the list was read. ⚠ ONE THAT FAILED A JUDGE ALONE IS STILL USED IN SESSIONS, so it does not say that it
 * rests; a host where both failed is there twice.
 */
export function restLine(row: Pick<AiRow, "resting">, now: number, t: Messages): string | null {
  const hosts = (row.resting?.hosts ?? []).filter(({ until }) => Date.parse(until) > now);
  if (!row.resting || hosts.length === 0) return null;
  const sessions = hosts.filter(({ why }) => why !== "judge-failed");
  const minutes = Math.ceil((Math.max(...(sessions.length > 0 ? sessions : hosts).map(({ until }) => Date.parse(until))) - now) / 60_000);
  if (sessions.length === 0) return fmt(t.ais.restingJudges, { minutes });
  return row.resting.everywhere ? fmt(t.ais.resting, { minutes }) : fmt(t.ais.restingHosts, { count: sessions.length, minutes });
}

/** The AIs of a list in their order, each with what keeps it from being chosen whatever the hosts are. */
export function membersOf(list: AiListRow, rows: readonly AiRow[]): Array<{ key: string; label: string; off: boolean; missing: boolean }> {
  return list.spec.members.map((key) => {
    const row = rows.find((one) => one.key === key);
    return { key, label: row?.label ?? key, off: !row?.enabled, missing: row?.programMissing === true };
  });
}

/** Whether a step that names it has an AI to use, whatever the hosts are: it is on, and so is one of its members. */
export function canChoose(row: AiRow, rows: readonly AiRow[]): boolean {
  if (!row.enabled) return false;
  return row.kind === "ai" ? !row.programMissing : membersOf(row, rows).some(({ off, missing }) => !off && !missing);
}

/** The programs a name stands for: an AI's own, or those of a list's AIs that are on. */
export function programsOf(name: string, rows: readonly AiRow[], programs: readonly ProgramCaps[]): ProgramCaps[] {
  const named = rows.find(({ key }) => key === name);
  const ones = named?.kind === "list" ? named.spec.members.flatMap((key) => rows.find((row) => row.key === key) ?? []) : named ? [named] : [];
  const ids = new Set(ones.flatMap((row) => (row.kind === "ai" && row.enabled ? [row.spec.program] : [])));
  return programs.filter(({ id }) => ids.has(id));
}
