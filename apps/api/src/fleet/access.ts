import { AppException } from "@podosoft/podokit-contracts";
import type { MuxSession } from "@pdmux/protocol";
import { SHARE_LEVEL_RANK, type ShareLevel } from "@pdmux/protocol/shares";
import type { DataSource } from "typeorm";
import { reachesTeamShares } from "../auth/session-client";
import type { Memberships } from "../auth/memberships";
import { Host } from "../hosts/host.entity";
import { Workflow } from "../workflows/workflow.entity";
import { ResourceShare } from "./resource-share.entity";
import { resolveScopeId, type ScopedSession } from "./session-scope";
import { boundToMembership, teamMemberIds } from "./team-member-ids";

/**
 * The one access decision for a host, a terminal session and a workflow.
 *
 * A resource lives in exactly one scope and the services below keep taking that one scope. This
 * decides, where a request comes in, WHICH scope a request may act in and at what level:
 *
 * - The caller's own scope (`resolveScopeId`): today's rules, unchanged. Level `home`; the route's
 *   existing guards (`assertCanManageFleet` and the rest) still decide what the caller may change.
 * - Otherwise a share (`resource_shares`) to a team the caller is in now (PodoKit `MEMBERSHIPS`), and
 *   only while the team sharing switch is on. The call then acts in the owner's `homeScope`.
 * - Anything else is the same 404 as a resource that does not exist: the answer must not say that
 *   somebody else has it.
 *
 * ⚠ ONLY PEOPLE. A request with an API key behind it never reaches a share: what a key or an MCP token
 * may reach is decided elsewhere (and MCP never goes through this). Opening a share to a key would let
 * it outlive the membership it came from.
 *
 * ⚠ A SHARE IS NEVER WIDER THAN THE OWNER. It counts only while the resource is still in the owner's
 * personal scope (moving a host ends it) and the owner still holds the team membership they shared from
 * (`ownerTeamMemberId`): leaving ends it, and joining again is a new membership that does not bring it back,
 * whether or not the notice of the leave arrived.
 *
 * ⚠ A SESSION SHARE LIVES WITH THE SESSION. It counts only while the host's latest report (its stored
 * heartbeat) lists that native session: once the session is closed or its PTY exits, the next report drops
 * it and the share opens nothing, the same 404 as a session that never existed. While the host is away the
 * report it last sent stands (an agent that is not connected attaches nothing anyway); a host that never
 * reported lists nothing. The share row stays until it is taken back or the host is deleted.
 */
export type NeededLevel = ShareLevel | "home";

export type AccessDecision =
  | { homeScope: string; level: "home"; via: "own" }
  | { homeScope: string; level: ShareLevel; via: "team"; teamId: string };

export interface AccessDependencies {
  /** The scope a host is filed under, or null when there is no such host. */
  hostScope(hostId: string): Promise<string | null>;
  /** The scope a workflow is filed under, or null when there is no such workflow. */
  workflowScope(workflowId: string): Promise<string | null>;
  /** Whether the host's latest stored report lists this native session; false with no report or no such host. */
  reportsSession(hostId: string, sessionKey: string): Promise<boolean>;
  /** The shares of one resource, whatever team. */
  sharesOf(target: ShareTarget): Promise<Pick<ResourceShare, "homeScope" | "teamId" | "level" | "ownerTeamMemberId">[]>;
  /** The owner's current team memberships: team id to PodoKit's `teamMember.id` (`fleet/team-member-ids.ts`). */
  teamMemberIds(userId: string): Promise<ReadonlyMap<string, string>>;
  /** PodoKit's memberships; undefined where there are none (the desktop). */
  memberships(): Pick<Memberships, "teams"> | undefined;
  /** The `teamSharing` app flag. */
  enabled(): Promise<boolean>;
}

export type ShareTarget =
  | { resourceType: "host"; hostId: string }
  | { resourceType: "session"; hostId: string; sessionKey: string }
  | { resourceType: "workflow"; workflowId: string };

/** The decision's reads over the application database. */
export function accessDependencies(
  dataSource: DataSource,
  memberships: AccessDependencies["memberships"],
  enabled: AccessDependencies["enabled"],
): AccessDependencies {
  const shares = dataSource.getRepository(ResourceShare);
  return {
    hostScope: async (id) => (await dataSource.getRepository(Host).findOne({ where: { id }, select: { id: true, organizationId: true } }))?.organizationId ?? null,
    workflowScope: async (id) => (await dataSource.getRepository(Workflow).findOne({ where: { id }, select: { id: true, organizationId: true } }))?.organizationId ?? null,
    reportsSession: async (hostId, sessionKey) =>
      reportedSession(await dataSource.getRepository(Host).findOne({ where: { id: hostId }, select: { id: true, lastHeartbeat: true } }), sessionKey) !== undefined,
    sharesOf: (target) => shares.find({ where: target, select: { id: true, homeScope: true, teamId: true, level: true, ownerTeamMemberId: true } }),
    teamMemberIds: (userId) => teamMemberIds(dataSource, userId),
    memberships,
    enabled,
  };
}

/** A native session as the host last listed it (its stored heartbeat), or undefined when that report does not list it. */
export function reportedSession(host: Pick<Host, "lastHeartbeat"> | null | undefined, sessionKey: string): MuxSession | undefined {
  return host?.lastHeartbeat?.sessions?.find((listed) => listed.sessionId === sessionKey);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HOST_NEEDS: readonly NeededLevel[] = ["view", "operate", "home"];
const WORKFLOW_NEEDS: readonly NeededLevel[] = ["view", "run", "home"];

export function hostNotFound(): AppException {
  return new AppException("HOST_NOT_FOUND", "Host not found", 404);
}

export function workflowNotFound(): AppException {
  return new AppException("WORKFLOW_NOT_FOUND", "Workflow not found", 404);
}

/** Seen through a share, but the share's level does not reach this. The resource is known to the caller already. */
export function shareLevelTooLow(): AppException {
  return new AppException("SHARE_LEVEL_TOO_LOW", "Your team's share does not allow this", 403);
}

export class AccessService {
  constructor(private readonly deps: AccessDependencies) {}

  /** May this session act on this host at `need`, and in which scope? Throws 404 `HOST_NOT_FOUND` or 403 `SHARE_LEVEL_TOO_LOW`. */
  async host(session: ScopedSession, hostId: string, need: NeededLevel): Promise<AccessDecision> {
    assertNeed(need, HOST_NEEDS);
    if (!UUID.test(hostId)) throw hostNotFound();
    const scope = await this.deps.hostScope(hostId);
    if (scope === null) throw hostNotFound();
    if (await this.ownScope(session, scope)) return { homeScope: scope, level: "home", via: "own" };
    const shared = await this.shared(session, scope, [{ resourceType: "host", hostId }]);
    return grant(shared, need, hostNotFound);
  }

  /**
   * One terminal session: the host's decision, or a share of that native session alone, whichever is
   * higher. A session share opens nothing else on the host.
   */
  async session(session: ScopedSession, hostId: string, sessionKey: string, need: NeededLevel): Promise<AccessDecision> {
    assertNeed(need, HOST_NEEDS);
    if (!UUID.test(hostId)) throw hostNotFound();
    const scope = await this.deps.hostScope(hostId);
    if (scope === null) throw hostNotFound();
    if (await this.ownScope(session, scope)) return { homeScope: scope, level: "home", via: "own" };
    const targets: ShareTarget[] = [{ resourceType: "host", hostId }];
    // Only a native session (a UUID) is shared on its own; a tmux id never names a session share.
    if (UUID.test(sessionKey)) targets.push({ resourceType: "session", hostId, sessionKey });
    const shared = await this.shared(session, scope, targets);
    return grant(shared, need, hostNotFound);
  }

  /** May this session act on this workflow at `need`? Runs and approval steps are decided through their workflow. */
  async workflow(session: ScopedSession, workflowId: string, need: NeededLevel): Promise<AccessDecision> {
    assertNeed(need, WORKFLOW_NEEDS);
    if (!UUID.test(workflowId)) throw workflowNotFound();
    const scope = await this.deps.workflowScope(workflowId);
    if (scope === null) throw workflowNotFound();
    if (await this.ownScope(session, scope)) return { homeScope: scope, level: "home", via: "own" };
    const shared = await this.shared(session, scope, [{ resourceType: "workflow", workflowId }]);
    return grant(shared, need, workflowNotFound);
  }

  /**
   * Whether `scope` is one of the caller's own: the scope their session acts in (`resolveScopeId`), or,
   * with team sharing on, their personal scope while an organization is active. A person's own scopes are
   * both then, and an organization being active no longer hides their own machines and workflows.
   *
   * ⚠ ONLY THE PERSON ON THE WEB. A key or the phone app keeps the one scope it acts in: what it reaches stays
   * what it reached before (`reachesTeamShares`).
   */
  async ownScope(session: ScopedSession, scope: string): Promise<boolean> {
    if (scope === resolveScopeId(session)) return true;
    if (!reachesTeamShares(session) || scope !== `personal:${session.user?.id}`) return false;
    try {
      return await this.deps.enabled();
    } catch {
      return false;
    }
  }

  /**
   * Whether team sharing is on now: the `teamSharing` app flag alone. A check that runs again and again
   * (a terminal's, an event stream's) asks this before it reads any share or team. A failed read is off.
   */
  async sharingOn(): Promise<boolean> {
    try {
      return await this.deps.enabled();
    } catch {
      return false;
    }
  }

  /** The highest share that still holds, or null. Never throws: a failed read opens nothing. */
  private async shared(session: ScopedSession, scope: string, targets: ShareTarget[]): Promise<{ level: ShareLevel; teamId: string; homeScope: string } | null> {
    const userId = session.user?.id;
    // A key or the phone app never reaches a share.
    if (typeof userId !== "string" || !reachesTeamShares(session)) return null;
    const owner = ownerOf(scope);
    // Only a personal scope is shared, and never back to its own owner: their own access is the scope rule's.
    if (owner === null || owner === userId) return null;
    try {
      if (!(await this.deps.enabled())) return null;
      const memberships = this.deps.memberships();
      if (!memberships) return null;
      const rows = (await Promise.all(targets.map((target) => this.liveSharesOf(target)))).flat().filter((row) => row.homeScope === scope);
      if (rows.length === 0) return null;
      const [mine, owners] = await Promise.all([memberships.teams(userId), this.deps.teamMemberIds(owner)]);
      const myTeams = new Set(mine.map((team) => team.teamId));
      let best: { level: ShareLevel; teamId: string; homeScope: string } | null = null;
      for (const row of rows) {
        if (!myTeams.has(row.teamId) || !boundToMembership(row, owners)) continue;
        if (!best || SHARE_LEVEL_RANK[row.level] > SHARE_LEVEL_RANK[best.level]) best = { level: row.level, teamId: row.teamId, homeScope: scope };
      }
      return best;
    } catch (error) {
      console.error("[access] Failed to read team shares:", error instanceof Error ? error.message : error);
      return null;
    }
  }

  /** The shares of a target that may count: none of a session the host's latest report does not list. */
  private async liveSharesOf(target: ShareTarget): Promise<Awaited<ReturnType<AccessDependencies["sharesOf"]>>> {
    if (target.resourceType === "session" && !(await this.deps.reportsSession(target.hostId, target.sessionKey))) return [];
    return this.deps.sharesOf(target);
  }
}

function grant(shared: { level: ShareLevel; teamId: string; homeScope: string } | null, need: NeededLevel, notFound: () => AppException): AccessDecision {
  if (!shared) throw notFound();
  if (need === "home" || SHARE_LEVEL_RANK[shared.level] < SHARE_LEVEL_RANK[need]) throw shareLevelTooLow();
  return { homeScope: shared.homeScope, level: shared.level, via: "team", teamId: shared.teamId };
}

function ownerOf(scope: string): string | null {
  return scope.startsWith("personal:") && scope.length > "personal:".length ? scope.slice("personal:".length) : null;
}

function assertNeed(need: NeededLevel, allowed: readonly NeededLevel[]): void {
  // A programming error, not a request's: the level table names a level this resource does not have.
  if (!allowed.includes(need)) throw new Error(`No ${need} level for this resource`);
}
