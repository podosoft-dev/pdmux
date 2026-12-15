/**
 * What the home page's work claim section shows, decided here and not in the component: the
 * word for a stage, the groups by repository and which rows fit before "show all".
 */
import type { ClaimStage } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { ClaimListItem, ClaimOwnerView, SeenOverlapView } from "./types";

type Copy = Messages["claims"];

/** The rows the section shows before "show all". */
export const CLAIM_ROWS = 8;

/** A stage in one word, the same word wherever a claim is drawn. */
export function claimStageWord(stage: ClaimStage, copy: Copy): string {
  return copy.stage[stage];
}

/** Who holds a claim: the session and its host, or the session alone when the host is gone from the scope. */
export function claimOwnerWords(owner: ClaimOwnerView, copy: Copy): string {
  return owner.hostLabel ? fmt(copy.owner, { session: owner.name, host: owner.hostLabel }) : owner.name;
}

/** The overlap chip's one word: the other session, and how many more. Null when nothing overlaps. */
export function claimOverlapWords(claim: ClaimListItem, copy: Copy): string | null {
  const [first, ...rest] = claim.overlaps;
  if (!first) return null;
  return rest.length === 0 ? fmt(copy.overlapsOne, { session: first.owner.name }) : fmt(copy.overlapsMore, { session: first.owner.name, n: rest.length });
}

export interface ClaimGroup {
  /** The repository as the newest claim wrote it. */
  repo: string;
  /** All of its claims, the newest first. */
  claims: ClaimListItem[];
}

/**
 * Claims by repository (letter case ignored, as the server compares them): the repository with
 * an overlap first, then the most recently updated; inside a group the newest first.
 */
export function claimGroups(claims: readonly ClaimListItem[]): ClaimGroup[] {
  const groups = new Map<string, ClaimListItem[]>();
  for (const claim of claims) {
    const key = claim.repo.trim().toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), claim]);
  }
  const newest = (items: readonly ClaimListItem[]): number => Math.max(...items.map((item) => Date.parse(item.updatedAt) || 0));
  const overlapping = (items: readonly ClaimListItem[]): boolean => items.some((item) => item.overlaps.length > 0);
  return [...groups.values()]
    .map((items) => [...items].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.id.localeCompare(b.id)))
    .sort((a, b) => Number(overlapping(b)) - Number(overlapping(a)) || newest(b) - newest(a) || (a[0]?.repo ?? "").localeCompare(b[0]?.repo ?? ""))
    .map((items) => ({ repo: items[0]?.repo ?? "", claims: items }));
}

/**
 * The groups cut to `limit` rows in order, unless everything is shown; a group with no row left
 * is dropped. `hidden` is how many rows "show all" would add.
 */
export function visibleClaimGroups(groups: readonly ClaimGroup[], limit: number, all: boolean): { groups: ClaimGroup[]; hidden: number } {
  const total = groups.reduce((sum, group) => sum + group.claims.length, 0);
  if (all || total <= limit) return { groups: [...groups], hidden: 0 };
  const shown: ClaimGroup[] = [];
  let left = limit;
  for (const group of groups) {
    if (left <= 0) break;
    const claims = group.claims.slice(0, left);
    shown.push({ repo: group.repo, claims });
    left -= claims.length;
  }
  return { groups: shown, hidden: total - limit };
}

/** The two hosts of a seen overlap, and the branch when both checkouts are on the same one. */
export function seenHostsWords(overlap: SeenOverlapView, copy: Copy): string {
  const hosts = fmt(copy.seenHosts, { a: overlap.a.host, b: overlap.b.host });
  return overlap.sameBranch && overlap.a.branch ? `${hosts} · ${fmt(copy.seenSameBranch, { branch: overlap.a.branch })}` : hosts;
}

/**
 * The same files of a seen overlap: the count first, so a cut line keeps it, then the names the server sent. "At least"
 * when a host's list was cut. Without names (a reader that may not see them) the count alone is the sentence.
 */
export function seenFilesWords(overlap: SeenOverlapView, copy: Copy): string {
  const count = fmt(overlap.countAtLeast ? copy.seenFilesAtLeast : copy.seenFilesCount, { n: overlap.count });
  if (!overlap.files || overlap.files.length === 0) return count;
  return fmt(copy.seenFilesNamed, { count, files: overlap.files.join(", ") });
}

/**
 * How many same files the server did not name ("and N more"), or null when it named all or none. Drawn apart from the
 * names, which a narrow screen cuts after two lines: this count must stay in view.
 */
export function seenFilesRestWords(overlap: SeenOverlapView, copy: Copy): string | null {
  if (!overlap.files || overlap.files.length === 0) return null;
  const rest = overlap.count - overlap.files.length;
  return rest > 0 ? fmt(copy.seenFilesRest, { n: rest }) : null;
}
