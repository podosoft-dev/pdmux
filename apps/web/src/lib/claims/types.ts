/**
 * Work claims as `GET /api/claims` returns them (`apps/api/src/claims/claims.service.ts`,
 * `docs/CLAIMS.md`). A claim is what a session says it is working on: a signal, never a lock.
 */
import type { ClaimPatternPair, ClaimStage } from "@pdmux/core";

export interface ClaimOwnerView {
  hostId: string | null;
  /** The host's name now; null for a host this scope no longer has. */
  hostLabel: string | null;
  backend: "native" | "tmux" | null;
  sessionId: string | null;
  tmuxId: string | null;
  runId: string | null;
  /** The session's name. */
  name: string;
}

export interface ClaimOverlapView {
  claimId: string;
  repo: string;
  issue: string | null;
  branch: string | null;
  stage: ClaimStage;
  owner: ClaimOwnerView;
  /** `mine` is the listed claim's pattern, `theirs` the other claim's. */
  pairs: ClaimPatternPair[];
  truncated: boolean;
}

export interface ClaimListItem {
  id: string;
  repo: string;
  issue: string | null;
  branch: string | null;
  paths: string[];
  stage: ClaimStage;
  revision: number;
  owner: ClaimOwnerView;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  overlaps: ClaimOverlapView[];
}

/** One host's checkout in a seen overlap (docs/CLAIMS.md §9): the host by its label, the checkout by its folder name. */
export interface SeenSideView {
  hostId: string;
  host: string;
  name: string;
  branch: string | null;
}

/**
 * Two checkouts of one repository on two hosts with the same file changed, as pdmux found them in the hosts'
 * Git reports. `repo` and `files` are null for a reader that may not see Git content.
 */
export interface SeenOverlapView {
  repo: string | null;
  a: SeenSideView;
  b: SeenSideView;
  sameBranch: boolean;
  files: string[] | null;
  count: number;
  countAtLeast: boolean;
}

export interface SeenOverlapsView {
  overlaps: SeenOverlapView[];
  /** More pairs than the server answered. */
  more: boolean;
  /** How old a host's report may be and still count. */
  freshSec: number;
}

/** What an older server (no `seen` in `GET /claims`) and a failed read amount to. */
export const NO_SEEN: SeenOverlapsView = { overlaps: [], more: false, freshSec: 0 };
