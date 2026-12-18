import { cutText, type GridHost } from "@pdmux/core";
import type { ListOrigin, ListShare, SharedSession, ShareLevel } from "@pdmux/protocol/shares";

/**
 * Where a host, terminal or workflow list entry comes from, and how it is shared, with team sharing on:
 * the entry's `sharing` field (`ListSharing`). With sharing off the field is absent and every function
 * here answers "no".
 */
export type Sharing = { origin: ListOrigin; share?: ListShare; sharedWith?: readonly ListShare[] };

/** What a list can be narrowed to. `team` narrows further to one team when `teamId` is set. */
export type OriginFilter = "all" | "mine" | "organization" | "team";
export const ORIGIN_FILTERS: readonly OriginFilter[] = ["all", "mine", "organization", "team"];
export type OriginChoice = { kind: OriginFilter; teamId: string | null };
export const ALL_ORIGINS: OriginChoice = { kind: "all", teamId: null };

const ORIGINS: readonly string[] = ["personal", "organization", "team"];
const LEVELS: readonly string[] = ["view", "operate", "run"];

function listShare(value: unknown): ListShare | null {
  if (typeof value !== "object" || value === null) return null;
  const { teamId, teamName, level } = value as Record<string, unknown>;
  if (typeof teamId !== "string" || typeof teamName !== "string" || typeof level !== "string" || !LEVELS.includes(level)) return null;
  return { teamId, teamName, level: level as ShareLevel };
}

/** The entry's sharing, or null when the list carries none (switch off, the desktop app, an older API). */
export function sharingOf(item: { sharing?: unknown }): Sharing | null {
  if (typeof item.sharing !== "object" || item.sharing === null) return null;
  const fields = item.sharing as Record<string, unknown>;
  if (typeof fields.origin !== "string" || !ORIGINS.includes(fields.origin)) return null;
  const origin = fields.origin as ListOrigin;
  const share = origin === "team" ? listShare(fields.share) : null;
  // A team entry without the team it came through is not one the list can name: treat it as unknown.
  if (origin === "team" && !share) return null;
  const sharedWith = Array.isArray(fields.sharedWith) ? fields.sharedWith.map(listShare).filter((entry): entry is ListShare => entry !== null) : [];
  return { origin, ...(share ? { share } : {}), ...(origin !== "team" && sharedWith.length ? { sharedWith } : {}) };
}

export function matchesOrigin(sharing: Sharing | null, choice: OriginChoice): boolean {
  if (choice.kind === "all" || !sharing) return choice.kind === "all";
  if (choice.kind === "mine") return sharing.origin === "personal";
  if (choice.kind === "organization") return sharing.origin === "organization";
  return sharing.origin === "team" && (choice.teamId === null || sharing.share?.teamId === choice.teamId);
}

export function originCounts(items: readonly (Sharing | null)[]): Record<OriginFilter, number> {
  const counts: Record<OriginFilter, number> = { all: 0, mine: 0, organization: 0, team: 0 };
  for (const sharing of items) for (const kind of ORIGIN_FILTERS) if (matchesOrigin(sharing, { kind, teamId: null })) counts[kind] += 1;
  return counts;
}

/**
 * The filters worth drawing, as the hosts page draws its state chips: a filter that would select nothing
 * is left out, and with fewer than two kinds of entry there is nothing to tell apart, so no filter at all.
 * That keeps the list as it was with the switch off (no `origin` anywhere) and for a person in no team
 * (no `team` entry, so no team filter).
 */
export function shownOriginFilters(items: readonly (Sharing | null)[], active: OriginChoice): OriginFilter[] {
  const counts = originCounts(items);
  const kinds = (["mine", "organization", "team"] as const).filter((kind) => counts[kind] > 0);
  if (kinds.length < 2 && active.kind === "all") return [];
  return ORIGIN_FILTERS.filter((kind) => kind === "all" || kind === active.kind || counts[kind] > 0);
}

/** The teams the list's team entries come through, once each, in the order they first appear. */
export function teamsOf(items: readonly (Sharing | null)[]): ListShare[] {
  const seen = new Map<string, ListShare>();
  for (const sharing of items) if (sharing?.share && !seen.has(sharing.share.teamId)) seen.set(sharing.share.teamId, sharing.share);
  return [...seen.values()];
}

/** How many code points of a team name a list cell shows before it cuts. */
export const TEAM_NAME_MAX = 24;

/** A team name cut by code point (never inside an emoji), with an ellipsis when it was cut. */
export function shortTeamName(name: string, max = TEAM_NAME_MAX): string {
  const cut = cutText(name, max);
  return [...cut].length < [...name].length ? `${cut}…` : cut;
}

/** What a list entry shows about sharing: the team it came through, that I share it, or nothing. */
export type ShareMark =
  | { kind: "team"; teamId: string; teamName: string; level: ShareLevel }
  | { kind: "shared"; teamId: string; teams: readonly ListShare[] };

/** Mine and the organization's show nothing unless I share them; a team entry always shows its team and level. */
export function shareMark(sharing: Sharing | null): ShareMark | null {
  if (!sharing) return null;
  if (sharing.origin === "team" && sharing.share) return { kind: "team", ...sharing.share };
  const first = sharing.sharedWith?.[0];
  return first ? { kind: "shared", teamId: first.teamId, teams: sharing.sharedWith ?? [] } : null;
}

/** The team page's sharing tab, where a share mark leads. */
export function sharingTabHref(teamId: string): string {
  return `/teams/${encodeURIComponent(teamId)}?tab=sharing`;
}

/**
 * Whether operating actions (files, input, power, collection, settings) may be offered. Only a team
 * entry shared at view takes them away; mine, the organization's and an operate share keep them.
 */
export function mayOperate(sharing: Sharing | null): boolean {
  return !(sharing?.origin === "team" && sharing.share?.level === "view");
}

/**
 * Whether a terminal pane is reached at view level only, so it offers no input and its host no files.
 * The most specific share decides: the pane's session when it is in `GET /shares/sessions` (which also
 * lists a session on a host I reach whole when the session is shared higher than the host), otherwise
 * the listed host. A host shared at view with one session shared at operate gives that session's pane
 * operate and every other pane on the host view. My own, the organization's, operate, sharing off and
 * anything unknown keep everything as before; the API refuses input and files at view either way.
 */
export function paneViewOnly(
  listed: { sharing?: unknown } | undefined,
  sessions: readonly Pick<SharedSession, "hostId" | "sessionKey" | "share">[],
  pane: { hostId: string; sessionId?: string },
): boolean {
  const shared = pane.sessionId === undefined ? undefined : sessions.find((entry) => entry.hostId === pane.hostId && entry.sessionKey === pane.sessionId);
  if (shared) return shared.share.level === "view";
  return listed ? !mayOperate(sharingOf(listed)) : false;
}

/**
 * The hosts I reach only through sessions a team shares on their own (`GET /shares/sessions` leaves out
 * hosts I reach whole), as the terminal grid needs them: named, reachable, and holding just those
 * sessions. Without them a pane on such a host reads as unreachable and its head shows the host's id.
 * Hosts in `listed` (my host list) are left out: the list already draws them.
 */
export function sharedSessionHosts(
  sessions: readonly Pick<SharedSession, "hostId" | "hostLabel" | "sessionKey" | "name">[],
  listed: { has(id: string): boolean },
): GridHost[] {
  const byHost = new Map<string, GridHost>();
  for (const shared of sessions) {
    if (listed.has(shared.hostId)) continue;
    const host = byHost.get(shared.hostId) ?? { id: shared.hostId, name: shared.hostLabel, online: true, nativeSessions: true, sessions: [], agentUpdate: null };
    const session = { name: shared.name ?? shared.sessionKey, backend: "native" as const, sessionId: shared.sessionKey };
    byHost.set(shared.hostId, { ...host, sessions: [...(host.sessions ?? []), session] });
  }
  return [...byHost.values()];
}

/** A session shared on its own, as the picker names it: its name when its host lists it, else `fallback` with the first 8 of its id. */
export function sharedSessionLabel(shared: Pick<SharedSession, "name" | "sessionKey">, fallback: (idPrefix: string) => string): string {
  return shared.name ?? fallback(shared.sessionKey.slice(0, 8));
}

/**
 * Whether the owner's actions (settings, update, move, delete) are offered. The fleet role (`canManage`)
 * describes only the active scope, so with sharing on: mine are always mine to manage, the organization's
 * by that role, a team's never (its level opens operating, not managing). With sharing off, the role alone.
 */
export function mayManage(sharing: Sharing | null, canManage: boolean): boolean {
  if (!sharing) return canManage;
  if (sharing.origin === "personal") return true;
  return sharing.origin === "organization" && canManage;
}

/** Whether the entry is someone else's, reached through a team: the owner's own controls are not mine. */
export function isTeamEntry(sharing: Sharing | null): boolean {
  return sharing?.origin === "team";
}
