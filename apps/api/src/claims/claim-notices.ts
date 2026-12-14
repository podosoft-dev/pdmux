import type { ClaimPatternPair } from "@pdmux/core";
import { createHash } from "node:crypto";

import { fill, noticeText, type NoticeCopy } from "../notifications/notice-copy";
import type { PdmuxNotice } from "../notifications/pdmux-notices";

/** Pattern pairs a notice names; the screen has the rest. */
export const NOTICE_PAIRS = 3;

/** One side of an overlap, as a notice names it: names only. */
export interface ClaimNoticeSide {
  claimId: string;
  revision: number;
  session: string;
  host: string;
  issue: string | null;
}

/**
 * The key that makes an overlap one notice per pair of claims until either side changes or
 * ends: both claims' ids and revisions, in a fixed order. A refresh keeps the revision.
 */
export function claimOverlapKey(a: Pick<ClaimNoticeSide, "claimId" | "revision">, b: Pick<ClaimNoticeSide, "claimId" | "revision">): string {
  const [first, second] = [a, b].sort((x, y) => (x.claimId < y.claimId ? -1 : x.claimId > y.claimId ? 1 : 0));
  return `claim.overlap:${first?.claimId}@${first?.revision}:${second?.claimId}@${second?.revision}`;
}

/**
 * What an overlap is, for the note it leaves: the repository and the set of pattern pairs. A
 * claim changed without changing these (its issue, its stage, a refresh) leaves the same shape,
 * so the note about it is not marked unread again. A hash, so it fits the note's key column.
 */
export function claimOverlapShape(repo: string, pairs: readonly ClaimPatternPair[], truncated: boolean): string {
  const set = [...new Set(pairs.map((pair) => JSON.stringify([pair.mine, pair.theirs])))].sort();
  return `overlap:${createHash("sha256").update(JSON.stringify([repo, set, truncated])).digest("hex").slice(0, 32)}`;
}

/**
 * `claim.overlap`: two sessions claimed paths that can be the same file in one repository.
 *
 * ⚠ NAMES ONLY, as every notice: the repository, the two sessions and hosts, their issue
 * keys and a few pattern pairs. Never a branch's content, a file, or anything else. Like
 * every pdmux notice it goes to the targets the server's notification rules name.
 */
export function claimOverlapNotice(input: {
  repo: string;
  mine: ClaimNoticeSide;
  theirs: ClaimNoticeSide;
  pairs: readonly ClaimPatternPair[];
  truncated: boolean;
}): PdmuxNotice {
  const side = (copy: NoticeCopy, value: ClaimNoticeSide): string =>
    fill(value.issue ? copy.claim.sideIssue : copy.claim.side, { session: value.session, host: value.host, issue: value.issue ?? "" });
  const pairs = (copy: NoticeCopy): string => {
    const named = input.pairs.slice(0, NOTICE_PAIRS).map((pair) => `${pair.mine} ↔ ${pair.theirs}`);
    if (input.truncated || input.pairs.length > NOTICE_PAIRS) named.push(copy.claim.more);
    return named.join(", ");
  };
  const words = noticeText((copy) => {
    const params = { repo: input.repo, first: side(copy, input.mine), second: side(copy, input.theirs), pairs: pairs(copy) };
    return { title: fill(copy.claim.overlap.title, params), message: fill(copy.claim.overlap.message, params) };
  });
  return {
    event: "claim.overlap",
    ...words,
    path: "/",
    dedupeKey: claimOverlapKey(input.mine, input.theirs),
  };
}
