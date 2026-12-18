import { AppException } from "@podosoft/podokit-contracts";
import {
  createShareInputSchema,
  levelFitsResource,
  SHARE_LEVEL_RANK,
  updateShareInputSchema,
  type ListShare,
  type ListSharing,
  type ShareLevel,
  type ShareRecord,
  type SharedSession,
  type ShareResourceType,
} from "@pdmux/protocol/shares";
import { In, type DataSource } from "typeorm";
import type { AuditService } from "../audit/audit.service";
import type { MembershipChange, Memberships, TeamMembership } from "../auth/memberships";
import { resolveScopeId, type ScopedSession } from "../fleet/session-scope";
import { reportedSession } from "../fleet/access";
import { reachesTeamShares } from "../auth/session-client";
import { boundToMembership, teamMemberIds } from "../fleet/team-member-ids";
import { Host } from "../hosts/host.entity";
import { Workflow } from "../workflows/workflow.entity";
import { ResourceShare } from "../fleet/resource-share.entity";

/**
 * Opening one's own resources to a team: create, list, change the level, revoke.
 *
 * The rules (the access decision in `fleet/access.ts` reads the rows these write):
 * - Only a resource of the caller's OWN personal scope (`personal:<me>`): not someone else's, not an
 *   organization's (an admin's role does not change that), and not one shared to the caller.
 * - Only to a team the caller is in now. Another organization's team, a team they left and a team that
 *   does not exist answer alike.
 * - Only the person who shared changes the level. A team manager may revoke anybody's share of their
 *   team, and does nothing else to it.
 * - A share ends when its owner leaves the team or the organization, and when the host moves. It is bound
 *   to the owner's membership of the team (`ownerTeamMemberId`), so coming back to the team does not bring
 *   it back, also when the notice of the leave was lost: the access decision and the listings skip it, and
 *   the next listing or share of the same resource ends it.
 * - Operate gives a person the machine's shell. Saving it needs `confirmOperate: true`, which the
 *   web app sends after the person confirmed.
 *
 * ⚠ PEOPLE ONLY. A request with an API key behind it answers as if the feature were off.
 */

export type ShareEndReason = "left-team" | "left-organization" | "host-moved" | "resource-deleted" | "team-deleted";

/** One share as the API returns it, with what a table needs to name it. */
export type ShareView = ShareRecord & { label: string | null; teamName: string | null; grantedByName: string | null };

export interface ShareActor {
  userId: string;
  name: string | null;
  email: string | null;
}

/** What the service writes to the audit log; the HTTP layer adds the request's address. */
export type ShareAudit = (entry: Omit<Parameters<AuditService["record"]>[0], "ip">) => Promise<void>;

export interface ShareDependencies {
  dataSource: DataSource;
  memberships(): Pick<Memberships, "teams" | "canManageTeam"> | undefined;
  enabled(): Promise<boolean>;
  audit: ShareAudit;
  /** A person's current team memberships, team id to `teamMember.id`; read from the database when not given. */
  teamMemberIds?(userId: string): Promise<ReadonlyMap<string, string>>;
}

export function sharingDisabled(): AppException {
  return new AppException("TEAM_SHARING_DISABLED", "This feature is disabled.", 404);
}

export function shareNotFound(): AppException {
  return new AppException("SHARE_NOT_FOUND", "Share not found", 404);
}

function teamNotFound(): AppException {
  return new AppException("TEAM_NOT_FOUND", "Team not found", 404);
}

function resourceNotFound(resourceType: ShareResourceType): AppException {
  return resourceType === "workflow"
    ? new AppException("WORKFLOW_NOT_FOUND", "Workflow not found", 404)
    : new AppException("HOST_NOT_FOUND", "Host not found", 404);
}

function ownerOnly(): AppException {
  return new AppException("SHARE_OWNER_ONLY", "Only the owner of a personal resource can share it or change its level", 403);
}

function invalid(message: string, details?: Record<string, unknown>): AppException {
  return new AppException("VALIDATION_ERROR", message, 400, details);
}

function confirmationRequired(): AppException {
  return new AppException("SHARE_CONFIRMATION_REQUIRED", "Sharing at the operate level needs confirmation", 400);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Operate on a host or a session must be confirmed; run on a workflow starts nothing on a machine by itself. */
function needsConfirmation(resourceType: ShareResourceType, level: ShareLevel): boolean {
  return resourceType !== "workflow" && level === "operate";
}

function toRecord(row: ResourceShare): ShareRecord {
  return {
    id: row.id,
    resourceType: row.resourceType,
    hostId: row.hostId,
    sessionKey: row.sessionKey,
    workflowId: row.workflowId,
    homeScope: row.homeScope,
    teamId: row.teamId,
    level: row.level,
    grantedBy: row.grantedBy,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

function auditTarget(row: ResourceShare): { targetType: string; targetId: string | null } {
  return row.resourceType === "workflow"
    ? { targetType: "workflow", targetId: row.workflowId }
    : { targetType: "host", targetId: row.hostId };
}

function shareMetadata(row: ResourceShare): Record<string, unknown> {
  return {
    shareId: row.id,
    resourceType: row.resourceType,
    ...(row.sessionKey ? { sessionKey: row.sessionKey } : {}),
    teamId: row.teamId,
    level: row.level,
    homeScope: row.homeScope,
    grantedBy: row.grantedBy,
  };
}

export class SharesService {
  constructor(private readonly deps: ShareDependencies) {}

  private get rows() {
    return this.deps.dataSource.getRepository(ResourceShare);
  }

  /** The caller's user id when team sharing is open to them; the feature's 404 otherwise. */
  async person(session: ScopedSession): Promise<{ userId: string; memberships: Pick<Memberships, "teams" | "canManageTeam"> }> {
    const userId = session.user?.id;
    // A key or the phone app: sharing is not there for them (`reachesTeamShares`).
    if (typeof userId !== "string" || !reachesTeamShares(session)) throw sharingDisabled();
    const memberships = this.deps.memberships();
    if (!memberships || !(await this.deps.enabled().catch(() => false))) throw sharingDisabled();
    return { userId, memberships };
  }

  async create(session: ScopedSession, actor: ShareActor, body: unknown): Promise<ShareView> {
    const { userId, memberships } = await this.person(session);
    const parsed = createShareInputSchema.safeParse(body);
    if (!parsed.success) throw invalid("Invalid share", { issues: parsed.error.issues.map((issue) => issue.message) });
    const input = parsed.data;
    // A native session's id; anything else names no session and must not reach a query.
    if (input.resourceType === "session" && !UUID.test(input.sessionKey)) throw invalid("Invalid share", { issues: ["sessionKey must be a native session id"] });
    const target = input.resourceType === "workflow"
      ? { resourceType: input.resourceType, hostId: null, sessionKey: null, workflowId: input.workflowId }
      : { resourceType: input.resourceType, hostId: input.hostId, sessionKey: input.resourceType === "session" ? input.sessionKey : null, workflowId: null };
    const scope = await this.scopeOf(target);
    const mine = `personal:${userId}`;
    if (scope !== mine) {
      // The caller's organization's resource is not theirs to share. Anyone else's, one shared to them
      // included, answers as a resource that does not exist.
      throw scope !== null && scope === safeScope(session) ? ownerOnly() : resourceNotFound(input.resourceType);
    }
    const teams = await memberships.teams(userId);
    const team = teams.find((candidate) => candidate.teamId === input.teamId);
    if (!team) throw teamNotFound();
    if (needsConfirmation(input.resourceType, input.level) && input.confirmOperate !== true) throw confirmationRequired();
    const membership = (await this.memberIds(userId)).get(team.teamId);
    if (!membership) throw teamNotFound();

    const existing = await this.rows.findOne({
      where: input.resourceType === "workflow"
        ? { resourceType: "workflow", workflowId: input.workflowId, teamId: team.teamId }
        : input.resourceType === "session"
          ? { resourceType: "session", hostId: input.hostId, sessionKey: input.sessionKey, teamId: team.teamId }
          : { resourceType: "host", hostId: input.hostId, teamId: team.teamId },
    });
    if (existing && !boundToMembership(existing, new Map([[team.teamId, membership]]))) {
      // Shared from a membership the owner has left since: that share ended, and this one is new.
      await this.end([existing], "left-team", null);
    } else if (existing) {
      if (existing.level !== input.level) {
        const before = existing.level;
        await this.rows.update({ id: existing.id }, { level: input.level });
        existing.level = input.level;
        await this.record("share.level", actor, existing, { from: before, to: input.level });
      }
      return this.view(existing, [team]);
    }
    const created = await this.rows.save(this.rows.create({ ...target, homeScope: mine, teamId: team.teamId, level: input.level, grantedBy: userId, ownerTeamMemberId: membership }));
    await this.record("share.create", actor, created);
    return this.view(created, [team]);
  }

  async update(session: ScopedSession, actor: ShareActor, shareId: string, body: unknown): Promise<ShareView> {
    const { userId, memberships } = await this.person(session);
    const parsed = updateShareInputSchema.safeParse(body);
    if (!parsed.success) throw invalid("Invalid share level");
    const { row, teams } = await this.visible(userId, memberships, shareId);
    // A team manager revokes; changing what someone else opened stays with them.
    if (row.grantedBy !== userId) throw ownerOnly();
    const level = parsed.data.level;
    if (!levelFitsResource(row.resourceType, level)) throw invalid("This level does not fit the resource", { resourceType: row.resourceType, level });
    if (needsConfirmation(row.resourceType, level) && row.level !== level && parsed.data.confirmOperate !== true) throw confirmationRequired();
    if (row.level !== level) {
      const before = row.level;
      await this.rows.update({ id: row.id }, { level });
      row.level = level;
      await this.record("share.level", actor, row, { from: before, to: level });
    }
    return this.view(row, teams);
  }

  async revoke(session: ScopedSession, actor: ShareActor, shareId: string): Promise<{ id: string }> {
    const { userId, memberships } = await this.person(session);
    const { row } = await this.visible(userId, memberships, shareId);
    const manager = row.grantedBy !== userId && await memberships.canManageTeam(userId, row.teamId).catch(() => false);
    if (row.grantedBy !== userId && !manager) throw ownerOnly();
    await this.rows.delete({ id: row.id });
    await this.record("share.revoke", actor, row, { by: row.grantedBy === userId ? "owner" : "team-manager" });
    return { id: row.id };
  }

  /** The shares of one team the caller is in. Owners who have left are swept first. */
  async ofTeam(session: ScopedSession, teamId: string): Promise<{ shares: ShareView[]; canManage: boolean }> {
    const { userId, memberships } = await this.person(session);
    const teams = await memberships.teams(userId);
    if (!teams.some((team) => team.teamId === teamId)) throw teamNotFound();
    const rows = await this.sweep(await this.rows.find({ where: { teamId }, order: { createdAt: "ASC" } }));
    return { shares: await this.views(rows, teams), canManage: await memberships.canManageTeam(userId, teamId).catch(() => false) };
  }

  /** What the caller has shared, every team. */
  async mine(session: ScopedSession): Promise<{ shares: ShareView[] }> {
    const { userId, memberships } = await this.person(session);
    const rows = await this.sweep(await this.rows.find({ where: { grantedBy: userId }, order: { createdAt: "ASC" } }));
    return { shares: await this.views(rows, await memberships.teams(userId)) };
  }

  /** The caller's personal hosts and workflows, the resources they may share, whatever organization is active. */
  async resources(session: ScopedSession): Promise<{ hosts: { id: string; label: string }[]; workflows: { id: string; name: string }[] }> {
    const { userId } = await this.person(session);
    const scope = `personal:${userId}`;
    const [hosts, workflows] = await Promise.all([
      this.deps.dataSource.getRepository(Host).find({ where: { organizationId: scope }, select: { id: true, label: true, sortOrder: true }, order: { sortOrder: "ASC" } }),
      this.deps.dataSource.getRepository(Workflow).find({ where: { organizationId: scope }, select: { id: true, name: true } }),
    ]);
    return { hosts: hosts.map(({ id, label }) => ({ id, label })), workflows: workflows.map(({ id, name }) => ({ id, name })) };
  }

  /**
   * The hosts shared to the caller's teams, at the best level, while their owner is still in the team
   * and the host is still in the owner's scope. Never the caller's own scope. Empty for a key or with the switch off.
   */
  async sharedHosts(session: ScopedSession): Promise<{ hostId: string; homeScope: string; teamId: string; teamName: string; level: ShareLevel }[]> {
    return (await this.sharedTo(session, "host")).map(({ id, ...share }) => ({ hostId: id, ...share }));
  }

  /**
   * One entry's `sharing`, as the lists give a team's entry (`ListSharing`), for the share that let the caller in
   * (`AccessService`): its team by the name the caller knows it by, and its level. A screen reads it to offer only
   * what that level opens.
   */
  async sharingFor(session: ScopedSession, share: { teamId: string; level: ShareLevel }): Promise<ListSharing> {
    const reach = await this.reach(session);
    return { origin: "team", share: { teamId: share.teamId, teamName: reach ? teamNameOf(reach.mine, share.teamId) : "", level: share.level } };
  }

  /** `sharedHosts` for workflows. */
  async sharedWorkflows(session: ScopedSession): Promise<{ workflowId: string; homeScope: string; teamId: string; teamName: string; level: ShareLevel }[]> {
    return (await this.sharedTo(session, "workflow")).map(({ id, ...share }) => ({ workflowId: id, ...share }));
  }

  /**
   * Native terminal sessions shared on their own to the caller's teams, at the best level, on hosts the
   * caller does not reach whole: the session picker lists that session and nothing else of its host. On a
   * host the caller reaches whole, a session is listed only when its own share is above the host's (host at
   * view, the session at operate): the host list gives the host's level, this list the session's, and the
   * pane opens at the higher. Empty for a key or with the switch off.
   */
  async sharedSessions(session: ScopedSession): Promise<SharedSession[]> {
    const reach = await this.reach(session);
    if (!reach) return [];
    const { userId, mine } = reach;
    const wholeHosts = new Map((await this.sharedTo(session, "host")).map((share) => [share.id, share.level]));
    const aboveHost = (row: ResourceShare): boolean => {
      const host = wholeHosts.get(row.hostId!);
      return host === undefined || SHARE_LEVEL_RANK[row.level] > SHARE_LEVEL_RANK[host];
    };
    const rows = (await this.rows.find({ where: { resourceType: "session", teamId: In(mine.map((team) => team.teamId)) } }))
      .filter((row) => row.hostId !== null && row.sessionKey !== null && aboveHost(row) && !this.ownedBy(row, session, userId));
    if (rows.length === 0) return [];
    const hosts = await this.deps.dataSource.getRepository(Host).find({ where: { id: In([...new Set(rows.map((row) => row.hostId!))]) }, select: { id: true, organizationId: true, label: true, lastHeartbeat: true } });
    const byId = new Map(hosts.map((host) => [host.id, host]));
    const owners = await this.ownerMemberships(rows);
    const best = new Map<string, SharedSession>();
    for (const row of rows) {
      const host = byId.get(row.hostId!);
      if (host?.organizationId !== row.homeScope || !boundToMembership(row, owners.get(row.grantedBy) ?? new Map())) continue;
      const key = `${row.hostId}\u0000${row.sessionKey}`;
      const current = best.get(key);
      if (current && SHARE_LEVEL_RANK[current.share.level] >= SHARE_LEVEL_RANK[row.level]) continue;
      // An ended session's share lists nothing: the host's latest report must still list it (`fleet/access.ts`).
      const listed = reportedSession(host, row.sessionKey!);
      if (!listed) continue;
      best.set(key, { hostId: row.hostId!, hostLabel: host.label, sessionKey: row.sessionKey!, name: listed.name, origin: "team", share: { teamId: row.teamId, teamName: teamNameOf(mine, row.teamId), level: row.level } });
    }
    return [...best.values()];
  }

  /**
   * The teams the caller has shared each of their own hosts or workflows with, by resource id, while each
   * share still holds (bound to the membership they shared from). Null with the switch off or for a key:
   * a list then carries nothing new.
   */
  async sharedOut(session: ScopedSession, resourceType: "host" | "workflow"): Promise<Map<string, ListShare[]> | null> {
    const reach = await this.reach(session);
    if (!reach) return null;
    const { userId, mine } = reach;
    const rows = await this.rows.find({ where: { resourceType, grantedBy: userId, homeScope: `personal:${userId}` }, order: { createdAt: "ASC" } });
    const owned = await this.memberIds(userId);
    const out = new Map<string, ListShare[]>();
    for (const row of rows) {
      const id = resourceType === "host" ? row.hostId : row.workflowId;
      if (id === null || !boundToMembership(row, owned)) continue;
      out.set(id, [...(out.get(id) ?? []), { teamId: row.teamId, teamName: teamNameOf(mine, row.teamId), level: row.level }]);
    }
    return out;
  }

  /** The caller and their teams when team sharing is open to them; null otherwise (a key, the switch off, the desktop). */
  private async reach(session: ScopedSession): Promise<{ userId: string; mine: TeamMembership[] } | null> {
    try {
      const { userId, memberships } = await this.person(session);
      return { userId, mine: await memberships.teams(userId) };
    } catch {
      return null;
    }
  }

  /** A share of the caller's own: granted by them, or of a scope their session acts in. */
  private ownedBy(row: ResourceShare, session: ScopedSession, userId: string): boolean {
    return row.grantedBy === userId || row.homeScope === safeScope(session) || row.homeScope === `personal:${userId}`;
  }

  /** Resources of one type shared to the caller's teams, best level each, still in the owner's scope and bound to their membership. */
  private async sharedTo(session: ScopedSession, resourceType: "host" | "workflow"): Promise<{ id: string; homeScope: string; teamId: string; teamName: string; level: ShareLevel }[]> {
    const reach = await this.reach(session);
    if (!reach || reach.mine.length === 0) return [];
    const { userId, mine } = reach;
    const idOf = (row: ResourceShare): string | null => (resourceType === "host" ? row.hostId : row.workflowId);
    const rows = (await this.rows.find({ where: { resourceType, teamId: In(mine.map((team) => team.teamId)) } }))
      .filter((row) => idOf(row) !== null && !this.ownedBy(row, session, userId));
    if (rows.length === 0) return [];
    const ids = [...new Set(rows.map((row) => idOf(row)!))];
    const places = resourceType === "host"
      ? await this.deps.dataSource.getRepository(Host).find({ where: { id: In(ids) }, select: { id: true, organizationId: true } })
      : await this.deps.dataSource.getRepository(Workflow).find({ where: { id: In(ids) }, select: { id: true, organizationId: true } });
    const scopes = new Map(places.map((place) => [place.id, place.organizationId]));
    const owners = await this.ownerMemberships(rows);
    const best = new Map<string, { id: string; homeScope: string; teamId: string; teamName: string; level: ShareLevel }>();
    for (const row of rows) {
      const id = idOf(row)!;
      if (scopes.get(id) !== row.homeScope || !boundToMembership(row, owners.get(row.grantedBy) ?? new Map())) continue;
      const current = best.get(id);
      if (current && SHARE_LEVEL_RANK[current.level] >= SHARE_LEVEL_RANK[row.level]) continue;
      best.set(id, { id, homeScope: row.homeScope, teamId: row.teamId, teamName: teamNameOf(mine, row.teamId), level: row.level });
    }
    return [...best.values()];
  }

  /** The host's shares, read before something that ends them (a move, a delete). */
  async ofHost(hostId: string): Promise<ResourceShare[]> {
    if (!UUID.test(hostId)) return [];
    return this.rows.find({ where: { hostId } });
  }

  /** The workflow's shares, read before deleting it ends them. */
  async ofWorkflow(workflowId: string): Promise<ResourceShare[]> {
    if (!UUID.test(workflowId)) return [];
    return this.rows.find({ where: { workflowId } });
  }

  /** End shares and say why. `actor` is the person whose action ended them, when there was one. */
  async end(rows: ResourceShare[], reason: ShareEndReason, actor: ShareActor | null): Promise<void> {
    if (rows.length === 0) return;
    await this.rows.delete({ id: In(rows.map((row) => row.id)) });
    for (const row of rows) await this.record("share.end", actor, row, { reason });
  }

  /** PodoKit's membership changes: an owner who leaves a team or the organization takes their shares there with them. */
  async membershipChanged(change: MembershipChange): Promise<void> {
    if (change.kind === "team-member-removed" && change.teamId && change.userId) {
      await this.end(await this.rows.find({ where: { teamId: change.teamId, grantedBy: change.userId } }), "left-team", null);
    } else if (change.kind === "member-removed" && change.userId) {
      const rows = await this.rows.find({ where: { grantedBy: change.userId } });
      const teams = await this.teamsOfOrganization(change.organizationId, [...new Set(rows.map((row) => row.teamId))]);
      await this.end(rows.filter((row) => teams.has(row.teamId)), "left-organization", null);
    } else if (change.kind === "team-deleted" && change.teamId) {
      // The foreign key has removed them already where there is one; this covers a database without it.
      await this.end(await this.rows.find({ where: { teamId: change.teamId } }), "team-deleted", null);
    }
  }

  private async teamsOfOrganization(organizationId: string, teamIds: string[]): Promise<Set<string>> {
    if (teamIds.length === 0) return new Set();
    const found: { id: string }[] = await this.deps.dataSource.createQueryBuilder()
      .select("t.id", "id").from("team", "t")
      .where("t.id IN (:...teamIds)", { teamIds }).andWhere('t."organizationId" = :organizationId', { organizationId })
      .getRawMany();
    return new Set(found.map((row) => row.id));
  }

  /** Each owner's current memberships, team id to `teamMember.id`. */
  private memberIds(userId: string): Promise<ReadonlyMap<string, string>> {
    return this.deps.teamMemberIds ? this.deps.teamMemberIds(userId) : teamMemberIds(this.deps.dataSource, userId);
  }

  private async ownerMemberships(rows: ResourceShare[]): Promise<Map<string, ReadonlyMap<string, string>>> {
    const owners = new Map<string, ReadonlyMap<string, string>>();
    for (const owner of new Set(rows.map((row) => row.grantedBy))) owners.set(owner, await this.memberIds(owner));
    return owners;
  }

  /**
   * Rows whose owner no longer holds the membership they shared from end here, in case the change notice
   * was lost: the owner left the team, or left and joined again.
   */
  private async sweep(rows: ResourceShare[]): Promise<ResourceShare[]> {
    const owners = await this.ownerMemberships(rows);
    const gone = rows.filter((row) => !boundToMembership(row, owners.get(row.grantedBy) ?? new Map()));
    await this.end(gone, "left-team", null);
    return rows.filter((row) => !gone.includes(row));
  }

  /** A share the caller can see: one of a team they are in. Anything else is the same 404. */
  private async visible(userId: string, memberships: Pick<Memberships, "teams">, shareId: string): Promise<{ row: ResourceShare; teams: TeamMembership[] }> {
    if (!UUID.test(shareId)) throw shareNotFound();
    const row = await this.rows.findOne({ where: { id: shareId } });
    const teams = await memberships.teams(userId);
    if (!row || !teams.some((team) => team.teamId === row.teamId)) throw shareNotFound();
    // A share whose owner has left the membership it came from has ended; nothing changes it any more.
    if ((await this.sweep([row])).length === 0) throw shareNotFound();
    return { row, teams };
  }

  private async scopeOf(target: { resourceType: ShareResourceType; hostId: string | null; workflowId: string | null }): Promise<string | null> {
    if (target.resourceType === "workflow") {
      return (await this.deps.dataSource.getRepository(Workflow).findOne({ where: { id: target.workflowId! }, select: { id: true, organizationId: true } }))?.organizationId ?? null;
    }
    return (await this.deps.dataSource.getRepository(Host).findOne({ where: { id: target.hostId! }, select: { id: true, organizationId: true } }))?.organizationId ?? null;
  }

  private async view(row: ResourceShare, teams: TeamMembership[]): Promise<ShareView> {
    return (await this.views([row], teams))[0]!;
  }

  private async views(rows: ResourceShare[], teams: TeamMembership[]): Promise<ShareView[]> {
    if (rows.length === 0) return [];
    const hostIds = [...new Set(rows.flatMap((row) => (row.hostId ? [row.hostId] : [])))];
    const workflowIds = [...new Set(rows.flatMap((row) => (row.workflowId ? [row.workflowId] : [])))];
    const userIds = [...new Set(rows.map((row) => row.grantedBy))];
    const [hosts, workflows, users] = await Promise.all([
      hostIds.length ? this.deps.dataSource.getRepository(Host).find({ where: { id: In(hostIds) }, select: { id: true, label: true } }) : [],
      workflowIds.length ? this.deps.dataSource.getRepository(Workflow).find({ where: { id: In(workflowIds) }, select: { id: true, name: true } }) : [],
      this.deps.dataSource.createQueryBuilder().select("u.id", "id").addSelect("u.name", "name").from("user", "u")
        .where("u.id IN (:...userIds)", { userIds }).getRawMany<{ id: string; name: string | null }>(),
    ]);
    const hostLabels = new Map(hosts.map((host) => [host.id, host.label]));
    const workflowNames = new Map(workflows.map((workflow) => [workflow.id, workflow.name]));
    const names = new Map(users.map((user) => [user.id, user.name]));
    return rows.map((row) => ({
      ...toRecord(row),
      label: row.workflowId ? workflowNames.get(row.workflowId) ?? null : hostLabels.get(row.hostId ?? "") ?? null,
      teamName: teams.find((team) => team.teamId === row.teamId)?.name ?? null,
      grantedByName: names.get(row.grantedBy) ?? null,
    }));
  }

  private async record(action: string, actor: ShareActor | null, row: ResourceShare, more: Record<string, unknown> = {}): Promise<void> {
    await this.deps.audit({
      action,
      actorId: actor?.userId ?? null,
      actorName: actor?.name ?? null,
      actorEmail: actor?.email ?? null,
      ...auditTarget(row),
      targetLabel: null,
      metadata: { ...shareMetadata(row), ...more },
    });
  }
}

function teamNameOf(teams: TeamMembership[], teamId: string): string {
  return teams.find((team) => team.teamId === teamId)?.name ?? "";
}

function safeScope(session: ScopedSession): string | null {
  try {
    return resolveScopeId(session);
  } catch {
    return null;
  }
}
