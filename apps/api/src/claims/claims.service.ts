import {
  CLAIM_LIMITS,
  claimNameProblem,
  claimOverlap,
  claimPathsProblem,
  claimRepoKey,
  claimRepoProblem,
  type ClaimPatternPair,
  type ClaimStage,
  cutText,
  dropUnsafeText,
} from "@pdmux/core";
import type { MuxSession } from "@pdmux/protocol";
import { In, LessThanOrEqual, MoreThan, type Repository } from "typeorm";

import { AppException } from "../common/app-exception";
import { isUniqueViolation } from "../automation/automation-slots";
import { HEARTBEAT_SESSIONS_MAX } from "../automation/off-life";
import { anotherSession, creationTime } from "../automation/same-session";
import { sessionKeyOf } from "../automation/session-dispatch.service";
import { ProductLogger } from "../logging/product-logger";
import type { PdmuxNotice } from "../notifications/pdmux-notices";
import { claimOverlapKorean, claimOverlapNotice, claimOverlapShape } from "./claim-notices";
import { WorkClaim } from "./work-claim.entity";
import type { SeenOverlapsService, SeenOverlapsView } from "./seen-overlaps.service";

export type ClaimBackend = "native" | "tmux";

/** A session, as automation permissions and leases name it: the native UUID or the tmux id. */
export interface ClaimSessionRef {
  hostId: string;
  backend: ClaimBackend;
  sessionKey: string;
}

export interface ClaimInput {
  repo: string;
  issue?: string | null;
  branch?: string | null;
  paths?: readonly string[];
  stage: ClaimStage;
  /** Seconds until it ends unless set again; `CLAIM_LIMITS.ttlDefaultSec` when absent. */
  ttlSec?: number;
}

export interface ClaimOwnerView {
  hostId: string | null;
  /** The host's name now; null for a run, or a host this scope no longer has. */
  hostLabel: string | null;
  backend: ClaimBackend | null;
  sessionId: string | null;
  tmuxId: string | null;
  runId: string | null;
  /** The session's name when the claim was last set. */
  name: string;
}

export interface ClaimView {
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
}

/** Another claim that overlaps, from the side of the claim it is listed under. */
export interface ClaimOverlapView {
  claimId: string;
  repo: string;
  issue: string | null;
  branch: string | null;
  stage: ClaimStage;
  owner: ClaimOwnerView;
  /** `mine` is the listed (or asking) claim's pattern, `theirs` the other one's. */
  pairs: ClaimPatternPair[];
  truncated: boolean;
}

export interface ClaimListItem extends ClaimView {
  overlaps: ClaimOverlapView[];
}

export interface ClaimSetResult {
  claim: ClaimView;
  overlaps: ClaimOverlapView[];
  /** A new claim, as opposed to setting an existing one again. */
  created: boolean;
  /** The issue, branch, paths or stage changed (or the claim is new); a refresh is false. */
  changed: boolean;
}

/** A workflow run's set (`setForRun`): the same, and whether the claim was there before the run's lease. */
export interface ClaimRunSetResult extends ClaimSetResult {
  /**
   * The session's claim on this repository existed and was not set under this lease: a person
   * or a tool set it. The run updated it and it stays theirs, so the lease's end leaves it.
   */
  adopted: boolean;
}

/** A session's claim as it stands, with the claims it overlaps. */
export interface ClaimWithOverlaps {
  claim: ClaimView;
  overlaps: ClaimOverlapView[];
}

/** What the service reads of a host: the scoped lookup (404 out of scope) and names for display. */
export interface ClaimHosts {
  get(organizationId: string, hostId: string): Promise<{ id: string; label: string; lastHeartbeat: { sessions?: MuxSession[] } | null }>;
  labels(hostIds: readonly string[]): Promise<Map<string, string>>;
}

export interface ClaimEvents {
  publishClaimsChanged(scopeId: string): void;
}

/**
 * The live claims one organization may hold. A safety bound, far above use: listing compares
 * every pair of claims in a repository.
 */
export const CLAIMS_PER_ORGANIZATION = 500;

/**
 * The session notes (`notes/session-notes.service.ts`): an overlap leaves one for the other side,
 * `about` the session whose claim overlaps it, so a newer overlap with that session replaces it.
 * `shape` is what the overlap is (`claimOverlapShape`): only a new shape marks the note unread again.
 */
export interface ClaimNotes {
  leaveOverlap(organizationId: string, to: ClaimSessionRef, text: string, shape: string, about: string, textKo: string | null): Promise<void>;
}

/** A claim is renewed while its session works, but never past this long after its owner last set it. */
export const CLAIM_RENEWED_AT_MOST_MS = CLAIM_LIMITS.ttlMaxSec * 1000;

/** The states in which a session works, or has work open in front of a person (`muxActivitySchema.state`). */
const WORKING_STATES: ReadonlySet<string> = new Set(["busy", "waiting", "draft"]);

/**
 * The later end a claim gets because its session works, or null when it keeps the one it has. Only once less than half
 * of its lifetime is left, so a claim is written about twice a lifetime and not on every heartbeat.
 *
 * ⚠ FROM `updatedAt`, WHICH ONLY ITS OWNER MOVES: a forgotten claim of a session that never rests still ends. A claim
 * past its end stays ended, though the sweep has not removed it yet: nobody saw it any more.
 */
export function renewedClaimEnd(row: Pick<WorkClaim, "expiresAt" | "updatedAt" | "ttlSec">, state: string | undefined, now: number): Date | null {
  if (state === undefined || !WORKING_STATES.has(state)) return null;
  const left = row.expiresAt.getTime() - now;
  const lifetime = (row.ttlSec ?? CLAIM_LIMITS.ttlDefaultSec) * 1000;
  if (left <= 0 || left >= lifetime / 2) return null;
  const end = Math.min(now + lifetime, row.updatedAt.getTime() + CLAIM_RENEWED_AT_MOST_MS);
  return end > row.expiresAt.getTime() ? new Date(end) : null;
}

export const CLAIMS_SWEEP_JOB = "pdmux.claims.sweep";

/**
 * Organizations whose pairwise answers the list keeps (least recently listed goes first). Each
 * keeps only the pairs of its live claims, so the memory follows the claims that exist.
 */
export const CLAIM_LIST_CACHE_ORGANIZATIONS = 64;

/** Compares two claims; `claimOverlap` from `@pdmux/core`, replaceable so a spec can count calls. */
export type ClaimCompare = typeof claimOverlap;

/** A pair of claim revisions as one key: the answer for it never changes, so it is computed once. */
function pairKey(a: WorkClaim, b: WorkClaim): string {
  return `${a.id}@${a.revision}|${b.id}@${b.revision}`;
}

/** PostgreSQL's 23503, or SQLite's FOREIGN KEY constraint failure: here, a lease row that is gone. */
function isForeignKeyViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const driver = (error as { driverError?: { code?: unknown } }).driverError;
  const code = (error as { code?: unknown }).code ?? driver?.code;
  return code === "23503" || code === "SQLITE_CONSTRAINT_FOREIGNKEY" || /FOREIGN KEY constraint failed|violates foreign key constraint/i.test(error.message);
}

/** An owner as one string, for `claimOverlap` and for comparing two claims' owners. */
/**
 * A session's name as a claim keeps and shows it. The session chose it, so it is not refused; but
 * every session of the organization reads it, on the home page, in the overlap notification and
 * in `pdmux-agent claim check`, so what a claim's other texts refuse is removed (`dropUnsafeText`).
 * Cleaned when read too: a row an older server stored passes here on its way out.
 */
export function claimOwnerName(name: string): string {
  return cutText(dropUnsafeText(name, { lines: false }), 255);
}

/** A report's sessions by what a claim names them with. */
function byKey(sessions: readonly MuxSession[]): Map<string, MuxSession> {
  const found = new Map<string, MuxSession>();
  for (const session of sessions) {
    for (const backend of ["tmux", "native"] as const) {
      const key = sessionKeyOf(session, backend);
      if (key !== null) found.set(`${backend}/${key}`, session);
    }
  }
  return found;
}

function ownerKeyOf(row: Pick<WorkClaim, "hostId" | "backend" | "sessionKey" | "runId">): string {
  return row.runId ? `run:${row.runId}` : `session:${row.hostId}/${row.backend}/${row.sessionKey}`;
}

function refKey(ref: ClaimSessionRef): string {
  return `session:${ref.hostId}/${ref.backend}/${ref.sessionKey}`;
}

/**
 * ⚠ NOT CLEANED: an issue and a branch are keys the caller chose and other claims are matched against, so the claim rule
 * (`claimNameProblem`) refuses a NUL, half of a character, an escape or a direction override in them with 400 and the caller
 * fixes the key. A cleaned key would be stored and match nothing real.
 */
const optional = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
};

export interface ClaimValue {
  repo: string;
  repoKey: string;
  issue: string | null;
  branch: string | null;
  paths: string[];
  stage: ClaimStage;
}

/** The input as it is stored, or 400 with the rule it broke. A dry run's held-back set checks its input with this too. */
export function claimValue(input: ClaimInput): ClaimValue {
  const repoProblem = claimRepoProblem(input.repo);
  if (repoProblem) throw new AppException(repoProblem.code, repoProblem.message, 400);
  const paths = [...(input.paths ?? [])];
  const pathProblem = claimPathsProblem(paths);
  if (pathProblem) {
    const where = pathProblem.index === undefined ? "" : ` (pattern ${pathProblem.index + 1})`;
    throw new AppException(pathProblem.code, `${pathProblem.message}${where}`, 400);
  }
  const issue = optional(input.issue);
  const branch = optional(input.branch);
  for (const problem of [claimNameProblem("issue", issue ?? ""), claimNameProblem("branch", branch ?? "")]) {
    if (problem) throw new AppException(problem.code, problem.message, 400);
  }
  return { repo: input.repo.trim(), repoKey: claimRepoKey(input.repo), issue, branch, paths, stage: input.stage };
}

function sameContent(row: WorkClaim, value: ClaimValue): boolean {
  return row.issue === value.issue && row.branch === value.branch && row.stage === value.stage
    && row.paths.length === value.paths.length && row.paths.every((path, index) => path === value.paths[index]);
}

/**
 * Work claims: what sessions say they are working on, and where those claims overlap
 * (`docs/CLAIMS.md`).
 *
 * ⚠ A CLAIM IS A SIGNAL, NOT A LOCK. Nothing in pdmux reads a claim to refuse, merge, block
 * or stop anything, approvals and dispatches included. This service stores, compares and
 * announces; what to do about an overlap is a person's call.
 *
 * ⚠ SCOPED LIKE EVERYTHING ELSE. Every read and write takes the caller's organization; a
 * claim in another one answers the same 404 as a claim that does not exist.
 *
 * A claim ends when its owner sets nothing for its lifetime (`sweep`), which a heartbeat makes
 * longer while the session works, when its session ends (`noteHeartbeat`), when it is released,
 * and with its host.
 */
export class ClaimsService {
  private readonly logger = new ProductLogger(ClaimsService.name);

  constructor(
    private readonly claims: Repository<WorkClaim>,
    private readonly hosts: ClaimHosts,
    private readonly events: ClaimEvents,
    private readonly notices: { emit(notice: PdmuxNotice): Promise<void> } | null,
    private readonly now: () => number = Date.now,
    private readonly compare: ClaimCompare = claimOverlap,
  ) {}

  private seenOverlaps: SeenOverlapsService | null = null;

  /** The seen overlaps (docs/CLAIMS.md §9) read the repositories; the composition root attaches them. */
  attachSeen(service: SeenOverlapsService): void {
    this.seenOverlaps = service;
  }

  /** What pdmux sees in the hosts' reports, apart from what the claims say. Sets nothing, refuses nothing. */
  async seen(organizationId: string, reader: { gitContent: boolean }): Promise<SeenOverlapsView> {
    return this.seenOverlaps ? this.seenOverlaps.list(organizationId, reader) : { overlaps: [], more: false, freshSec: 0 };
  }

  /**
   * ⚠ THE LIST DOES NOT COMPARE EVERY PAIR ON EVERY READ. A crafted pair of claims that cannot
   * overlap costs about 6.5 ms to compare (measured 2026-12-14, Bun 1.4.4, 50 patterns of
   * alternating `**` and `x*y` segments each), and the list is read on every claim change by
   * every open home page. The answer for two claims depends only on their paths, which only a
   * new revision changes, so it is kept per pair of revisions: a list compares only the pairs
   * that a set, a new claim or a restart made new. Pairs of claims that are gone are dropped
   * on the next list.
   */
  private readonly listed = new Map<string, Map<string, ReturnType<ClaimCompare>>>();

  /**
   * When the session that each claim of a host is of was made (`creationTime`), by the claim's id: what the report it was
   * set by said, or the first one after that said it.
   *
   * ⚠ IN MEMORY, AND NOT THE ONLY RECORD: after a restart the report the host stored last says it (`noteHeartbeat`'s
   * `before`). One API replica holds the agents' sockets (`docs/AUTOMATION.md` §4).
   */
  private readonly madeAt = new Map<string, Map<string, number>>();

  /**
   * Sets the session's claim on a repository: creates it, or updates the one it has. Every
   * set refreshes the lifetime; only a change of issue, branch, paths or stage raises the
   * revision, and only a new or changed claim announces its overlaps.
   *
   * The session must be in the host's last heartbeat: a claim names a running session, and
   * its name is taken from there.
   */
  async set(organizationId: string, ref: ClaimSessionRef, input: ClaimInput): Promise<ClaimSetResult> {
    const { claim, overlaps, created, changed } = await this.write(organizationId, ref, input, null);
    return { claim, overlaps, created, changed };
  }

  /**
   * A workflow run's `claim.set`: sets the session's claim as `set` does, under the lease row
   * `leaseSlotId` the run holds on that session.
   *
   * ⚠ ONLY A CLAIM THIS CREATES GOES WITH THE LEASE. One that was there (`adopted`) is a person's
   * or a tool's: it is updated and keeps no lease, so the run's end leaves it. No lease (`null`),
   * or a lease row that goes while this writes, refuses the set (`CLAIM_NO_LEASE`): a run holds
   * no claim for a session it does not hold.
   */
  async setForRun(organizationId: string, ref: ClaimSessionRef, input: ClaimInput, leaseSlotId: string | null): Promise<ClaimRunSetResult> {
    if (leaseSlotId === null) throw new AppException("CLAIM_NO_LEASE", "The run no longer holds this session, so it cannot claim work for it.", 409);
    return this.write(organizationId, ref, input, leaseSlotId);
  }

  private async write(organizationId: string, ref: ClaimSessionRef, input: ClaimInput, leaseSlotId: string | null): Promise<ClaimRunSetResult> {
    const value = claimValue(input);
    const ttlSec = input.ttlSec ?? CLAIM_LIMITS.ttlDefaultSec;
    if (!Number.isInteger(ttlSec) || ttlSec < CLAIM_LIMITS.ttlMinSec || ttlSec > CLAIM_LIMITS.ttlMaxSec) {
      throw new AppException("CLAIM_TTL_INVALID", `A claim lives between ${CLAIM_LIMITS.ttlMinSec} seconds and 7 days.`, 400);
    }
    const host = await this.hosts.get(organizationId, ref.hostId);
    const session = (host.lastHeartbeat?.sessions ?? []).find((candidate) => sessionKeyOf(candidate, ref.backend) === ref.sessionKey);
    if (!session) {
      throw new AppException("CLAIM_SESSION_NOT_FOUND", "The session is not in the host's last report. A claim names a running session; try again after the next heartbeat.", 404);
    }
    const now = this.now();
    const expiresAt = new Date(now + ttlSec * 1000);
    const ownerName = claimOwnerName(session.name);
    for (let attempt = 0; ; attempt += 1) {
      let existing = await this.claims.findOne({ where: { hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, repoKey: value.repoKey } });
      // Ended but not swept yet: a new claim, as far as anybody can tell. So is one of the session that had the key before.
      if (existing && (existing.expiresAt.getTime() <= now || anotherSession(this.madeAt.get(ref.hostId)?.get(existing.id), creationTime(session)))) {
        await this.claims.delete({ id: existing.id });
        existing = null;
      }
      if (!existing) {
        const live = await this.claims.count({ where: { organizationId, expiresAt: MoreThan(new Date(now)) } });
        if (live >= CLAIMS_PER_ORGANIZATION) {
          throw new AppException("CLAIM_LIMIT_REACHED", `An organization has at most ${CLAIMS_PER_ORGANIZATION} claims at a time; release the ones that are done.`, 409);
        }
      }
      const changed = !existing || !sameContent(existing, value);
      const adopted = leaseSlotId !== null && existing !== null && existing.leaseSlotId !== leaseSlotId;
      const row = existing ?? this.claims.create({ organizationId, hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, runId: null, leaseSlotId, revision: 1 });
      Object.assign(row, { ...value, ownerName, expiresAt, ttlSec: input.ttlSec ?? null, revision: existing && changed ? existing.revision + 1 : row.revision });
      let saved: WorkClaim;
      try {
        saved = await this.claims.save(row);
      } catch (error) {
        // Two sets for one session and repository at once: the second updates the first.
        if (!existing && attempt === 0 && isUniqueViolation(error)) continue;
        // The lease row went while this ran, and the claim with it: read again, as a new claim.
        if (attempt === 0 && isForeignKeyViolation(error)) continue;
        // Read again and still refused: the run's own lease row is the one that is gone.
        if (isForeignKeyViolation(error)) throw new AppException("CLAIM_NO_LEASE", "The run's lease on this session ended, so it holds no claim for it.", 409);
        throw error;
      }
      this.keepTime(ref.hostId, saved.id, creationTime(session));
      const others = await this.liveInRepo(organizationId, saved.repoKey, saved.id);
      const labels = await this.hosts.labels([saved.hostId, ...others.map((other) => other.hostId)].filter((id): id is string => id !== null));
      const overlaps = this.overlapsOf(saved, others, labels);
      if (changed) this.announce(saved, others, overlaps, labels);
      this.events.publishClaimsChanged(organizationId);
      return { claim: this.view(saved, labels), overlaps, created: !existing, changed, adopted };
    }
  }

  /** The session's live claims, each with the claims it overlaps now. Sets nothing. */
  async current(organizationId: string, ref: ClaimSessionRef): Promise<ClaimWithOverlaps[]> {
    const rows = await this.claims.find({
      where: { organizationId, hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, expiresAt: MoreThan(new Date(this.now())) },
      order: { repoKey: "ASC" },
    });
    const result: ClaimWithOverlaps[] = [];
    for (const row of rows) {
      const others = await this.liveInRepo(organizationId, row.repoKey, row.id);
      const labels = await this.hosts.labels([row.hostId, ...others.map((other) => other.hostId)].filter((id): id is string => id !== null));
      result.push({ claim: this.view(row, labels), overlaps: this.overlapsOf(row, others, labels) });
    }
    return result;
  }

  /**
   * A workflow run's `claim.release`: removes the session's claims set under the lease row
   * `leaseSlotId` (on `repo`, or all of them), and counts the ones it leaves, which a person or
   * a tool set. No lease (`null`) releases nothing: the run's claims went with it.
   */
  async releaseForRun(organizationId: string, ref: ClaimSessionRef, leaseSlotId: string | null, repo?: string): Promise<{ released: ClaimView[]; kept: number }> {
    if (repo !== undefined) {
      const problem = claimRepoProblem(repo);
      if (problem) throw new AppException(problem.code, problem.message, 400);
    }
    const rows = await this.claims.find({
      where: {
        organizationId,
        hostId: ref.hostId,
        backend: ref.backend,
        sessionKey: ref.sessionKey,
        expiresAt: MoreThan(new Date(this.now())),
        ...(repo !== undefined ? { repoKey: claimRepoKey(repo) } : {}),
      },
    });
    const mine = rows.filter((row) => leaseSlotId !== null && row.leaseSlotId === leaseSlotId);
    if (mine.length === 0) return { released: [], kept: rows.length };
    const labels = await this.hosts.labels([ref.hostId]);
    await this.claims.delete({ id: In(mine.map((row) => row.id)) });
    this.events.publishClaimsChanged(organizationId);
    return { released: mine.map((row) => this.view(row, labels)), kept: rows.length - mine.length };
  }

  /**
   * Leases ended (`AutomationSlots.onEnded`). The claims a run set under them went with their
   * rows in the same statement (`ON DELETE CASCADE`), so there is nothing to delete here; this
   * tells the screens of those organizations to read the claims again.
   */
  leasesEnded(rows: ReadonlyArray<{ kind: string; organizationId: string }>): void {
    for (const scope of new Set(rows.filter((row) => row.kind === "lease").map((row) => row.organizationId))) this.events.publishClaimsChanged(scope);
  }

  /**
   * The claims a set would overlap, without writing anything. `asking` is the asker's own
   * session, whose claims are not compared with themselves.
   */
  async check(organizationId: string, input: { repo: string; paths?: readonly string[]; asking?: ClaimSessionRef | null }): Promise<ClaimOverlapView[]> {
    const value = claimValue({ repo: input.repo, paths: input.paths ?? [], stage: "plan" });
    if (input.asking) await this.hosts.get(organizationId, input.asking.hostId);
    const owner = input.asking ? refKey(input.asking) : "check";
    const others = await this.liveInRepo(organizationId, value.repoKey, null);
    const labels = await this.hosts.labels(others.map((other) => other.hostId).filter((id): id is string => id !== null));
    const overlaps: ClaimOverlapView[] = [];
    for (const other of others) {
      const overlap = claimOverlap({ owner, repo: value.repo, paths: value.paths }, { owner: ownerKeyOf(other), repo: other.repo, paths: other.paths });
      if (overlap) overlaps.push(this.overlapView(other, overlap.pairs, overlap.truncated, labels));
    }
    return overlaps;
  }

  /**
   * Releases a claim. Without `force` the caller names the owning session, and a claim of
   * another session is refused (`CLAIM_OWNER_MISMATCH`). `force` is for an administrator,
   * which the caller has checked.
   */
  async release(organizationId: string, claimId: string, by: { owner: ClaimSessionRef } | { force: true }): Promise<ClaimView> {
    const row = await this.claims.findOne({ where: { id: claimId, organizationId } });
    if (!row) throw new AppException("CLAIM_NOT_FOUND", "Claim not found", 404);
    if ("owner" in by && ownerKeyOf(row) !== refKey(by.owner)) {
      throw new AppException("CLAIM_OWNER_MISMATCH", "This claim belongs to another session. Only its own session releases it; an administrator can release it with force.", 403);
    }
    return this.remove(organizationId, row);
  }

  /** The session that holds a live claim: where a note "to the holder of this claim" goes. */
  async holderOf(organizationId: string, claimId: string): Promise<ClaimSessionRef> {
    const row = await this.claims.findOne({ where: { id: claimId, organizationId, expiresAt: MoreThan(new Date(this.now())) } });
    // A claim no session holds (the reserved run owner) has nobody to leave a note for.
    if (!row?.hostId || !row.backend || !row.sessionKey) {
      throw new AppException("CLAIM_NOT_FOUND", "This claim ended, or there is no such claim here. Its session may still run: `pdmux-agent note who` lists the sessions, and `pdmux-agent note send --to '<name>@<host>'` leaves one a note.", 404);
    }
    return { hostId: row.hostId, backend: row.backend, sessionKey: row.sessionKey };
  }

  /** Releases the session's own claim on a repository. */
  async releaseOwn(organizationId: string, ref: ClaimSessionRef, repo: string): Promise<ClaimView> {
    const problem = claimRepoProblem(repo);
    if (problem) throw new AppException(problem.code, problem.message, 400);
    await this.hosts.get(organizationId, ref.hostId);
    const row = await this.claims.findOne({ where: { organizationId, hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey, repoKey: claimRepoKey(repo) } });
    if (!row) throw new AppException("CLAIM_NOT_FOUND", "Claim not found", 404);
    return this.remove(organizationId, row);
  }

  /** Every live claim of the organization, by repository, each with the claims it overlaps. */
  async list(organizationId: string): Promise<ClaimListItem[]> {
    const rows = await this.claims.find({
      where: { organizationId, expiresAt: MoreThan(new Date(this.now())) },
      order: { repoKey: "ASC", updatedAt: "DESC", id: "ASC" },
    });
    const labels = await this.hosts.labels([...new Set(rows.map((row) => row.hostId).filter((id): id is string => id !== null))]);
    const byRepo = new Map<string, WorkClaim[]>();
    for (const row of rows) byRepo.set(row.repoKey, [...(byRepo.get(row.repoKey) ?? []), row]);
    const overlaps = new Map<string, ClaimOverlapView[]>(rows.map((row) => [row.id, []]));
    const known = this.listed.get(organizationId) ?? new Map<string, ReturnType<ClaimCompare>>();
    const kept = new Map<string, ReturnType<ClaimCompare>>();
    for (const group of byRepo.values()) {
      // Each pair once; the answer for the other side swaps the pattern pairs.
      for (let i = 0; i < group.length; i += 1) {
        for (let j = i + 1; j < group.length; j += 1) {
          const a = group[i] as WorkClaim;
          const b = group[j] as WorkClaim;
          // Kept with the lower id as "mine", so the key does not depend on the list's order.
          const [low, high] = a.id < b.id ? [a, b] : [b, a];
          const key = pairKey(low, high);
          const stored = known.has(key)
            ? (known.get(key) ?? null)
            : this.compare({ owner: ownerKeyOf(low), repo: low.repo, paths: low.paths }, { owner: ownerKeyOf(high), repo: high.repo, paths: high.paths });
          kept.set(key, stored);
          const overlap = stored && low !== a ? { ...stored, pairs: stored.pairs.map((pair) => ({ mine: pair.theirs, theirs: pair.mine })) } : stored;
          if (!overlap) continue;
          overlaps.get(a.id)?.push(this.overlapView(b, overlap.pairs, overlap.truncated, labels));
          overlaps.get(b.id)?.push(this.overlapView(a, overlap.pairs.map((pair) => ({ mine: pair.theirs, theirs: pair.mine })), overlap.truncated, labels));
        }
      }
    }
    // Only the live pairs stay, and the organization listed last moves to the end of the queue.
    this.listed.delete(organizationId);
    this.listed.set(organizationId, kept);
    while (this.listed.size > CLAIM_LIST_CACHE_ORGANIZATIONS) this.listed.delete(this.listed.keys().next().value as string);
    return rows.map((row) => ({ ...this.view(row, labels), overlaps: overlaps.get(row.id) ?? [] }));
  }

  /**
   * A claim ends with its session. A heartbeat that does not report a session ends its
   * claims, with the rules the automation permissions use and one more:
   *
   * - tmux: the agent keeps sending the last list it read while tmux does not answer, so a
   *   stalled tmux ends nothing, and a list without the session means it ended (a replaced
   *   tmux server reuses `$0`, so its old claims must not pass to the new session).
   * - native: the agent leaves native sessions out of a beat when the engine does not
   *   answer. A beat proves the engine answered only when it lists at least one native
   *   session or says so (`nativeListed`, from agent 0.1.54); only such a beat ends a native
   *   claim. Otherwise the claim ends with its lifetime. `nativeListed: false` overrules the
   *   list: one of the host's engines answered and another, which may hold the session, did not.
   * - a list at the protocol's cap (256) may have been cut, so it ends nothing.
   *
   * ⚠ A SESSION THAT IS STILL LISTED CAN BE ANOTHER ONE: the machine or tmux started again while the agent was away, so no
   * beat was without it. Another creation time under the key ends the claim too, native ones included (`anotherSession`).
   * Where either time is not known, as of an agent that reports none, the key decides. `before`: the sessions of the
   * report this one replaced, which say it for a claim this process did not see being set.
   *
   * It also keeps the session's name current: a renamed session's claims show the new name.
   *
   * And a claim lives on while its session works (`renewedClaimEnd`). That is not the owner setting
   * it: `updatedAt` and `revision` stay, and no overlap is announced again. A claim a workflow run
   * holds still goes with the run's lease.
   */
  async noteHeartbeat(hostId: string, sessions: MuxSession[], nativeListed?: boolean, before: readonly MuxSession[] = []): Promise<void> {
    const rows = await this.claims.find({ where: { hostId } });
    if (rows.length === 0) {
      this.madeAt.delete(hostId);
      return;
    }
    const live = byKey(sessions);
    const earlier = byKey(before);
    const times = this.madeAt.get(hostId);
    const there = new Set(rows.map((row) => row.id));
    for (const id of [...(times?.keys() ?? [])]) if (!there.has(id)) times?.delete(id);
    const cut = sessions.length >= HEARTBEAT_SESSIONS_MAX;
    const nativeAnswered = nativeListed ?? sessions.some((session) => sessionKeyOf(session, "native") !== null);
    const ended: WorkClaim[] = [];
    const renamed: WorkClaim[] = [];
    const renewed: WorkClaim[] = [];
    const now = this.now();
    for (const row of rows) {
      const key = `${row.backend}/${row.sessionKey}`;
      const session = live.get(key);
      const was = earlier.get(key);
      const madeAt = times?.get(row.id) ?? (was ? creationTime(was) : null);
      if (session && anotherSession(madeAt, creationTime(session))) {
        ended.push(row);
        continue;
      }
      if (session) {
        this.keepTime(hostId, row.id, madeAt ?? creationTime(session));
        if (session.name && claimOwnerName(session.name) !== row.ownerName) renamed.push(Object.assign(row, { ownerName: claimOwnerName(session.name) }));
        const end = renewedClaimEnd(row, session.activity?.state, now);
        // ⚠ ONLY WHILE ITS END IS THE ONE READ: its owner may have set it, or released it, since.
        if (end && (await this.claims.update({ id: row.id, expiresAt: row.expiresAt }, { expiresAt: end, updatedAt: () => '"updatedAt"' })).affected !== 0) renewed.push(row);
        continue;
      }
      if (cut) continue;
      if (row.backend === "tmux" || (row.backend === "native" && nativeAnswered)) ended.push(row);
    }
    if (ended.length > 0) await this.claims.delete({ id: In(ended.map((row) => row.id)) });
    for (const row of ended) this.madeAt.get(hostId)?.delete(row.id);
    // `update`, not `save`: a rename is not the owner setting the claim, so `updatedAt` stays.
    // The column's own value: the owner may have set it since it was read.
    for (const row of renamed) await this.claims.update({ id: row.id }, { ownerName: row.ownerName, updatedAt: () => '"updatedAt"' });
    if (ended.length > 0) this.logger.log(`Ended sessions lost their claims host=${hostId} claims=${ended.length}`);
    for (const scope of new Set([...ended, ...renamed, ...renewed].map((row) => row.organizationId))) this.events.publishClaimsChanged(scope);
  }

  /** Keeps when the session of a claim was made; a report that does not say it changes nothing. */
  private keepTime(hostId: string, claimId: string, madeAt: number | null): void {
    if (madeAt === null) return;
    const times = this.madeAt.get(hostId) ?? new Map<string, number>();
    this.madeAt.set(hostId, times.set(claimId, madeAt));
  }

  /** Removes the claims whose lifetime ended; returns how many. */
  async sweep(): Promise<number> {
    const over = LessThanOrEqual(new Date(this.now()));
    const expired = await this.claims.find({ where: { expiresAt: over }, select: { id: true, organizationId: true } });
    if (expired.length === 0) return 0;
    // Still over when it goes: a heartbeat or its owner may have given it a later end since it was read.
    await this.claims.delete({ id: In(expired.map((row) => row.id)), expiresAt: over });
    for (const scope of new Set(expired.map((row) => row.organizationId))) this.events.publishClaimsChanged(scope);
    return expired.length;
  }

  /**
   * A host left `organizationId` (moved to another scope): its claims there end, since a claim
   * never leaves its organization. A removed host's claims went with the row (`ON DELETE
   * CASCADE`); this only tells the screen.
   */
  async hostLeft(hostId: string, organizationId: string): Promise<void> {
    const result = await this.claims.delete({ hostId, organizationId });
    if ((result.affected ?? 0) > 0) this.logger.log(`A host left its organization with claims host=${hostId} claims=${String(result.affected)}`);
    this.events.publishClaimsChanged(organizationId);
  }

  private async remove(organizationId: string, row: WorkClaim): Promise<ClaimView> {
    const labels = await this.hosts.labels(row.hostId ? [row.hostId] : []);
    const view = this.view(row, labels);
    await this.claims.delete({ id: row.id });
    this.events.publishClaimsChanged(organizationId);
    return view;
  }

  private async liveInRepo(organizationId: string, repoKey: string, except: string | null): Promise<WorkClaim[]> {
    const rows = await this.claims.find({ where: { organizationId, repoKey, expiresAt: MoreThan(new Date(this.now())) }, order: { updatedAt: "DESC", id: "ASC" } });
    return except ? rows.filter((row) => row.id !== except) : rows;
  }

  private overlapsOf(claim: WorkClaim, others: WorkClaim[], labels: Map<string, string>): ClaimOverlapView[] {
    const result: ClaimOverlapView[] = [];
    for (const other of others) {
      const overlap = claimOverlap({ owner: ownerKeyOf(claim), repo: claim.repo, paths: claim.paths }, { owner: ownerKeyOf(other), repo: other.repo, paths: other.paths });
      if (overlap) result.push(this.overlapView(other, overlap.pairs, overlap.truncated, labels));
    }
    return result;
  }

  /** One notice per overlapping claim; the dedupe key keeps it to one per pair of revisions. */
  private notes: ClaimNotes | null = null;

  /** Where the note to the other session of a new overlap goes (`notes/`); set at start-up. */
  setNotes(notes: ClaimNotes): void {
    this.notes = notes;
  }

  /**
   * A new or changed claim overlaps others: a notification for the people, and a note for
   * each session whose claim was there first, so the program in it can read who overlaps it.
   * Both once per pair of claim revisions.
   */
  private announce(claim: WorkClaim, others: WorkClaim[], overlaps: ClaimOverlapView[], labels: Map<string, string>): void {
    for (const overlap of overlaps) {
      const other = others.find((row) => row.id === overlap.claimId);
      if (!other) continue;
      const side = (row: WorkClaim) => ({
        claimId: row.id,
        revision: row.revision,
        session: claimOwnerName(row.ownerName),
        host: (row.hostId ? labels.get(row.hostId) : null) ?? "?",
        issue: row.issue,
      });
      const [mine, theirs] = [side(claim), side(other)];
      const notice = claimOverlapNotice({ repo: claim.repo, mine, theirs, pairs: overlap.pairs, truncated: overlap.truncated });
      if (this.notices) void this.notices.emit(notice);
      if (this.notes && other.hostId && other.backend && other.sessionKey) {
        const shape = claimOverlapShape(claim.repo, overlap.pairs, overlap.truncated);
        void this.notes.leaveOverlap(other.organizationId, { hostId: other.hostId, backend: other.backend, sessionKey: other.sessionKey }, notice.message, shape, ownerKeyOf(claim), claimOverlapKorean(notice, [mine, theirs]));
      }
    }
  }

  private owner(row: WorkClaim, labels: Map<string, string>): ClaimOwnerView {
    return {
      hostId: row.hostId,
      hostLabel: row.hostId ? labels.get(row.hostId) ?? null : null,
      backend: row.backend,
      sessionId: row.backend === "native" ? row.sessionKey : null,
      tmuxId: row.backend === "tmux" ? row.sessionKey : null,
      runId: row.runId,
      name: claimOwnerName(row.ownerName),
    };
  }

  private view(row: WorkClaim, labels: Map<string, string>): ClaimView {
    return {
      id: row.id,
      repo: row.repo,
      issue: row.issue,
      branch: row.branch,
      paths: [...row.paths],
      stage: row.stage,
      revision: row.revision,
      owner: this.owner(row, labels),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    };
  }

  private overlapView(other: WorkClaim, pairs: ClaimPatternPair[], truncated: boolean, labels: Map<string, string>): ClaimOverlapView {
    return { claimId: other.id, repo: other.repo, issue: other.issue, branch: other.branch, stage: other.stage, owner: this.owner(other, labels), pairs, truncated };
  }
}
