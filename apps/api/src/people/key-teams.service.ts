import type { SQL } from "bun";
import type { User } from "better-auth";
import { z } from "zod";

import type { AuditEntry } from "../audit/audit-events";
import { API_KEY_FORBIDDEN } from "@podosoft/podokit-contracts";
import type { ActingPerson } from "../auth/key-acting";
import { reportedSession } from "../fleet/access";
import { keyNow, type KeysNow } from "../key-permissions/key-now";
import { assertOrganizationsEnabled, organizationRoleNames, organizationRolesAllow, readOrganizationRoles } from "../auth/org-members";
import { assertTeamsEnabled, managesEveryTeam, readTeamAccess, TEAM_FORBIDDEN, TEAM_MEMBER_NOT_FOUND, TEAM_MEMBER_NOT_IN_ORGANIZATION, TEAM_NOT_FOUND, type TeamReference, type TeamService } from "../auth/org-teams";
import { AppException } from "../common/app-exception";
import { assertStorable } from "../common/text-cut";
import { permissionAudit, type HeldPermission, type KeyPermissionsService, type PermissionKey, type PermissionRefusal } from "../key-permissions/key-permissions.service";
import { ProductLogger } from "../logging/product-logger";

const logger = new ProductLogger("KeyTeams");

/**
 * The teams of one organization, for a personal API key with the extra permission `teams:manage`: who is in the
 * organization, a new team, and who is in a team. A signed-in person does all of this in the web app and is not
 * answered here.
 *
 * - ⚠ THE KEY ACTS IN THE ONE ORGANIZATION IT WAS MADE IN. Another organization's team answers as one that does not exist.
 * - ⚠ THE PERMISSION AND THE ROLE ARE READ AGAIN BEFORE EVERY WRITE. The role is the person's role IN THE ORGANIZATION;
 *   being a server administrator, or a manager of the one team, is not enough.
 * - A team manager is made and removed by people only, and a key never puts its own person into a team: that would open to
 *   the key's holder what colleagues shared with that team.
 */

/** A key can fill an organization with teams faster than a person can clear them away. */
export const KEY_TEAM_LIMIT = 50;
export const KEY_TEAM_NAME_MAX = 100;
/** How many people one call changes. */
export const KEY_TEAM_CHANGES_MAX = 20;
/** How many people, teams and invitations one list names; the totals say how many there are. */
export const KEY_LIST_MAX = 500;

const NEEDS: PermissionRefusal = { code: API_KEY_FORBIDDEN, message: "This API key may not manage teams", status: 403 };
const NEEDS_ONE: PermissionRefusal = { ...NEEDS, message: "This API key may not read who is in the organization" };

/** The key asking, whichever door it came through. */
export interface KeyCaller {
  key: PermissionKey;
  /** The organization it was made in; null for a key made outside one. */
  organizationId: string | null;
  clientAddress: string | null;
}

export interface KeyTeamsDependencies {
  sql: SQL;
  teams: Pick<TeamService, "add" | "remove">;
  flags: () => Promise<{ organization: boolean; teams: boolean }>;
  /** Whether team shares count at all now. */
  sharingOn: () => Promise<boolean>;
  permissions: () => Pick<KeyPermissionsService, "require" | "requireOne">;
  /** How the key itself is read again: it may be deleted, turned off or run out while a call goes on. */
  keys: KeysNow;
  userOf: (userId: string) => Promise<User | null>;
  /** Better Auth's own way to make a team, as this person. */
  createTeam: (person: ActingPerson, team: { name: string; organizationId: string }) => Promise<{ id: string; name: string }>;
  /** Runs `work` while no other key changes a team of that organization, in this process or another replica. */
  exclusively: <T>(organizationId: string, work: () => Promise<T>) => Promise<T>;
  audit: (entry: AuditEntry) => Promise<void>;
  now?: () => number;
}

export type TeamChangeOutcome = "added" | "already-in-team" | "removed" | "not-in-team" | "refused" | "failed";

export interface TeamPersonResult {
  userId: string;
  /** Null for somebody who is not in the organization: whether there is such a person is not said. */
  name: string | null;
  outcome: TeamChangeOutcome;
  code?: string;
  /** Removed, and managed the team at that moment: named a manager after the check that refuses managers. */
  manager?: true;
}

/** Shares by what they open. ⚠ COUNTS ONLY: never whose they are or what they are called. */
export interface ShareCount {
  hosts: number;
  sessions: number;
  workflows: number;
  /** Of the hosts and sessions, how many let the team type, which is a shell on that machine. */
  typing: number;
  /** Of the workflows, how many the team may run. */
  running: number;
}

export interface TeamMembersPlan {
  team: { id: string; name: string };
  /** What would happen to each person. */
  people: TeamPersonResult[];
  /** What the team's shares open to the people who would be added. */
  opens: ShareCount;
  /** What ends for the whole team, because the people who would be removed shared it. */
  ends: ShareCount;
  /** With the switch off, no share opens anything until it is on. */
  sharingOn: boolean;
}

export interface TeamCreatePlan {
  organization: { id: string; name: string };
  name: string;
}

const ID = z.string().min(1).max(128);
const createSchema = z.strictObject({ name: z.string().max(4_096), confirm: z.boolean().optional() });
const changeSchema = z.strictObject({ add: z.array(ID).max(200).default([]), remove: z.array(ID).max(200).default([]), confirm: z.boolean().optional() });

function invalid(message: string): AppException {
  return new AppException("VALIDATION_ERROR", message, 400);
}

function teamNotFound(): AppException {
  return new AppException(TEAM_NOT_FOUND, "Team not found", 404);
}

function roleTooLow(): AppException {
  return new AppException(TEAM_FORBIDDEN, "Your role in this organization does not allow this", 403);
}

function parseName(body: unknown): string {
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) throw invalid("Send the name of the team, and nothing else but confirm");
  const name = parsed.data.name.trim();
  assertStorable({ name });
  if (name.length === 0 || [...name].length > KEY_TEAM_NAME_MAX) throw invalid(`A team's name has 1 to ${KEY_TEAM_NAME_MAX} characters`);
  return name;
}

function parseChange(body: unknown): { add: string[]; remove: string[] } {
  const parsed = changeSchema.safeParse(body);
  if (!parsed.success) throw invalid("Send add and remove, each a list of user ids, and nothing else but confirm");
  const add = [...new Set(parsed.data.add)];
  const remove = [...new Set(parsed.data.remove)];
  assertStorable({ add, remove });
  if (add.some((userId) => remove.includes(userId))) throw invalid("The same person is in add and in remove");
  const count = add.length + remove.length;
  if (count < 1 || count > KEY_TEAM_CHANGES_MAX) throw invalid(`Change 1 to ${KEY_TEAM_CHANGES_MAX} people at a time`);
  return { add, remove };
}

function sameName(name: string): string {
  return name.normalize("NFKC").trim().toLowerCase();
}

interface Standing {
  name: string;
  inTeam: boolean;
  manager: boolean;
}

/** What is asked for one person comes to, given where they stand now. `added` and `removed` are still to be done. */
function judge(action: "add" | "remove", userId: string, callerId: string, standing: Standing | null): TeamPersonResult {
  const name = standing?.name ?? null;
  if (action === "remove") {
    if (!standing?.inTeam) return { userId, name, outcome: "not-in-team" };
    return standing.manager ? { userId, name, outcome: "refused", code: "TEAM_MANAGER_PERSON_ONLY" } : { userId, name, outcome: "removed" };
  }
  if (userId === callerId) return { userId, name, outcome: "refused", code: "TEAM_SELF_PERSON_ONLY" };
  if (!standing) return { userId, name, outcome: "refused", code: TEAM_MEMBER_NOT_IN_ORGANIZATION };
  return { userId, name, outcome: standing.inTeam ? "already-in-team" : "added" };
}

export class KeyTeamsService {
  constructor(private readonly deps: KeyTeamsDependencies) {}

  /** The organizations of the key's person. Only the one the key was made in is described, and with its people. */
  async organizations(caller: KeyCaller): Promise<{ organizations: unknown[] }> {
    // Whom to invite is judged by the same list as whom to put into a team.
    await this.deps.permissions().requireOne(caller.key, ["teams:manage", "organizations:invite"], NEEDS_ONE);
    const flags = await this.deps.flags();
    assertOrganizationsEnabled(flags);
    const mine = await this.deps.sql<Array<{ id: string; name: string; role: string | null }>>`
      SELECT o."id", o."name", m."role" FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
      WHERE m."userId" = ${caller.key.userId} ORDER BY o."name", o."id"
    `;
    if (caller.organizationId === null) {
      return { organizations: mine.map(({ id, name, role }) => ({ id, name, myRoles: organizationRoleNames(role), keyWorksHere: false })) };
    }
    const own = mine.find(({ id }) => id === caller.organizationId);
    if (!own) return { organizations: [] };
    const roles = organizationRoleNames(own.role);
    const [people, teams, invitations] = await Promise.all([
      this.peopleOf(own.id),
      flags.teams ? this.teamsOf(own.id) : { teams: [], teamsTotal: 0 },
      // As in the web app: only a role that may invite sees who was invited, and only an owner sees an owner's invitation.
      organizationRolesAllow(roles, { invitation: ["create"] }) ? this.invitationsTo(own.id, roles.includes("owner")) : [],
    ]);
    return {
      organizations: [{
        id: own.id, name: own.name, myRoles: roles, keyWorksHere: true, teamsOn: flags.teams, mayManageTeams: flags.teams && managesEveryTeam(roles),
        ...people, ...teams, waitingInvitations: invitations,
      }],
    };
  }

  private async peopleOf(organizationId: string): Promise<{ people: unknown[]; peopleTotal: number }> {
    const { sql } = this.deps;
    const rows = await sql<Array<{ userId: string; name: string; email: string; role: string | null }>>`
      SELECT m."userId", u."name", u."email", m."role" FROM "member" m JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ${organizationId} ORDER BY u."email", u."id" LIMIT ${KEY_LIST_MAX}
    `;
    const [total] = await sql<Array<{ count: number | string }>>`SELECT count(*) AS "count" FROM "member" WHERE "organizationId" = ${organizationId}`;
    return { people: rows.map(({ role, ...person }) => ({ ...person, roles: organizationRoleNames(role) })), peopleTotal: Number(total?.count ?? 0) };
  }

  private async teamsOf(organizationId: string): Promise<{ teams: unknown[]; teamsTotal: number }> {
    const { sql } = this.deps;
    const rows = await sql<Array<{ id: string; name: string }>>`
      SELECT "id", "name" FROM "team" WHERE "organizationId" = ${organizationId} ORDER BY "name", "id"
    `;
    const shown = rows.slice(0, KEY_LIST_MAX);
    const members = await sql<Array<{ teamId: string; userId: string; manager: number }>>`
      SELECT tm."teamId", tm."userId", CASE WHEN mgr."teamMemberId" IS NULL THEN 0 ELSE 1 END AS "manager"
      FROM "teamMember" tm
      JOIN "team" t ON t."id" = tm."teamId"
      JOIN "member" m ON m."organizationId" = t."organizationId" AND m."userId" = tm."userId"
      LEFT JOIN "team_manager" mgr ON mgr."teamMemberId" = tm."id"
      WHERE t."organizationId" = ${organizationId} ORDER BY tm."userId"
    `;
    const byTeam = new Map<string, { userId: string; manager: boolean }[]>();
    for (const { teamId, userId, manager } of members) {
      const inIt = byTeam.get(teamId) ?? [];
      inIt.push({ userId, manager: manager === 1 });
      byTeam.set(teamId, inIt);
    }
    return {
      teams: shown.map(({ id, name }) => {
        const inIt = byTeam.get(id) ?? [];
        return { id, name, members: inIt.slice(0, KEY_LIST_MAX), membersTotal: inIt.length };
      }),
      teamsTotal: rows.length,
    };
  }

  /** ⚠ WITHOUT THE ID, which is the link the invited person follows. The query does not even read it. */
  private async invitationsTo(organizationId: string, seesOwners: boolean): Promise<unknown[]> {
    const rows = await this.deps.sql<Array<{ email: string; role: string | null; expiresAt: string | Date }>>`
      SELECT "email", "role", "expiresAt" FROM "invitation"
      WHERE "organizationId" = ${organizationId} AND "status" = 'pending' ORDER BY "expiresAt" DESC, "email" LIMIT ${KEY_LIST_MAX}
    `;
    return rows.flatMap(({ email, role, expiresAt }) => {
      const until = new Date(expiresAt);
      const roles = organizationRoleNames(role);
      if (until.getTime() <= this.now() || (!seesOwners && roles.includes("owner"))) return [];
      return [{ email, roles, expiresAt: until.toISOString() }];
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * The permission, the key as it is now, its own organization, then the switch: the permission first, so that a key
   * without it learns nothing.
   */
  private async writing({ key, organizationId }: KeyCaller): Promise<{ used: HeldPermission; organizationId: string }> {
    const used = await this.deps.permissions().require(key, "teams:manage", NEEDS);
    if ((await keyNow(key.keyId, key.userId, this.deps.keys))?.tier !== key.tier) {
      throw new AppException("UNAUTHORIZED", "This API key no longer works", 401);
    }
    if (organizationId === null) {
      throw new AppException(API_KEY_FORBIDDEN, "Teams are managed with a key made in their organization", 403, { reason: "organization" });
    }
    assertTeamsEnabled(await this.deps.flags());
    return { used, organizationId };
  }

  private async assertMayCreate(callerId: string, organizationId: string, name: string): Promise<void> {
    const roles = await readOrganizationRoles(this.deps.sql, callerId, organizationId);
    if (!roles || !organizationRolesAllow(roles, { team: ["create"] })) throw roleTooLow();
    const teams = await this.deps.sql<Array<{ name: string }>>`SELECT "name" FROM "team" WHERE "organizationId" = ${organizationId}`;
    if (teams.some((team) => sameName(team.name) === sameName(name))) {
      throw new AppException("TEAM_NAME_TAKEN", "The organization has a team of this name", 409);
    }
    if (teams.length >= KEY_TEAM_LIMIT) {
      throw new AppException("TEAM_LIMIT", `The organization has ${teams.length} teams, and an API key makes none beyond ${KEY_TEAM_LIMIT}`, 409);
    }
  }

  /** Judges a new team as `create` would, and makes nothing. */
  async createPlan(caller: KeyCaller, body: unknown): Promise<{ plan: TeamCreatePlan; used: HeldPermission }> {
    const { used, organizationId } = await this.writing(caller);
    const name = parseName(body);
    await this.assertMayCreate(caller.key.userId, organizationId, name);
    const [organization] = await this.deps.sql<Array<{ id: string; name: string }>>`SELECT "id", "name" FROM "organization" WHERE "id" = ${organizationId}`;
    if (!organization) throw roleTooLow();
    return { plan: { organization: { id: organization.id, name: organization.name }, name }, used };
  }

  async create(caller: KeyCaller, body: unknown): Promise<{ team: { id: string; name: string }; used: HeldPermission }> {
    const { organizationId } = await this.writing(caller);
    const name = parseName(body);
    const { key, clientAddress } = caller;
    const user = await this.deps.userOf(key.userId);
    if (!user || !key.tier) throw roleTooLow();
    const person: ActingPerson = { user, key: { keyId: key.keyId, name: key.name, userId: key.userId, tier: key.tier, scopes: [], organizationId }, clientAddress };
    const { team, used } = await this.deps.exclusively(organizationId, async () => {
      await this.assertMayCreate(key.userId, organizationId, name);
      // Waiting for the others may have taken a while.
      const { used } = await this.writing(caller);
      return { team: await this.deps.createTeam(person, { name, organizationId }), used };
    });
    // Better Auth's own row has the person and the key; this one says which permission the key used.
    await this.record(caller, user, used, { action: "key.permission.used", targetType: "team", targetId: team.id, targetLabel: team.name }, { did: "team.create", organizationId });
    return { team, used };
  }

  private async record(caller: KeyCaller, user: User | null, used: HeldPermission, entry: Pick<AuditEntry, "action" | "targetType" | "targetId" | "targetLabel">, metadata: Record<string, unknown>): Promise<void> {
    const { key, clientAddress } = caller;
    await this.deps.audit({
      ...entry, actorId: key.userId, actorName: user?.name ?? null, actorEmail: user?.email ?? null, ip: clientAddress,
      metadata: { ...metadata, apiKey: { id: key.keyId, name: key.name }, ...permissionAudit(used) },
    });
  }

  /** The team, when it is in the key's organization and the person manages every team there now. */
  private async managed(callerId: string, organizationId: string, teamId: string): Promise<TeamReference> {
    const access = await readTeamAccess(this.deps.sql, callerId, teamId);
    if (access?.organizationId !== organizationId) throw teamNotFound();
    // ⚠ NOT `canManageMembers`, which the manager of this one team has too.
    if (!access.canManageManagers) throw roleTooLow();
    return { teamId, team: access.team, organizationId, organization: access.organization };
  }

  /** Somebody in the organization and where they stand in the team; null for anybody else, whoever they are. */
  private async standing(organizationId: string, teamId: string, userId: string): Promise<Standing | null> {
    const [row] = await this.deps.sql<Array<{ name: string; inTeam: number; manager: number }>>`
      SELECT u."name", CASE WHEN tm."id" IS NULL THEN 0 ELSE 1 END AS "inTeam",
        CASE WHEN mgr."teamMemberId" IS NULL THEN 0 ELSE 1 END AS "manager"
      FROM "member" m
      JOIN "user" u ON u."id" = m."userId"
      LEFT JOIN "teamMember" tm ON tm."teamId" = ${teamId} AND tm."userId" = m."userId"
      LEFT JOIN "team_manager" mgr ON mgr."teamMemberId" = tm."id"
      WHERE m."organizationId" = ${organizationId} AND m."userId" = ${userId}
    `;
    return row ? { name: row.name, inTeam: row.inTeam === 1, manager: row.manager === 1 } : null;
  }

  /**
   * The team's shares that count now, by who made them. The rule is the access decision's (`fleet/access.ts`): the owner is
   * still in the team by the membership they shared from, and the host or the workflow is still where it was.
   */
  private async liveShares(teamId: string): Promise<{ resourceType: string; level: string; grantedBy: string }[]> {
    const shares = await this.deps.sql<Array<{ resourceType: string; level: string; grantedBy: string; hostId: string | null; sessionKey: string | null }>>`
      SELECT s."resourceType", s."level", s."grantedBy", s."hostId", s."sessionKey"
      FROM "resource_shares" s
      JOIN "teamMember" tm ON tm."id" = s."ownerTeamMemberId" AND tm."teamId" = s."teamId" AND tm."userId" = s."grantedBy"
      JOIN "team" t ON t."id" = s."teamId"
      JOIN "member" m ON m."organizationId" = t."organizationId" AND m."userId" = s."grantedBy"
      LEFT JOIN "hosts" h ON h."id" = s."hostId"
      LEFT JOIN "workflows" w ON w."id" = s."workflowId"
      WHERE s."teamId" = ${teamId}
        AND s."homeScope" = CASE WHEN s."resourceType" = 'workflow' THEN w."organizationId" ELSE h."organizationId" END
    `;
    // A session share opens nothing once the host's report no longer lists the session. One report read per host.
    const reports = new Map<string, Parameters<typeof reportedSession>[0]>();
    for (const { resourceType, hostId } of shares) {
      if (resourceType === "session" && hostId && !reports.has(hostId)) reports.set(hostId, await this.reportOf(hostId));
    }
    return shares.filter(({ resourceType, hostId, sessionKey }) => resourceType !== "session" || reportedSession(reports.get(hostId!), sessionKey!) !== undefined);
  }

  private async reportOf(hostId: string): Promise<Parameters<typeof reportedSession>[0]> {
    const [host] = await this.deps.sql<Array<{ lastHeartbeat: unknown }>>`SELECT "lastHeartbeat" FROM "hosts" WHERE "id" = ${hostId}`;
    // SQLite gives the column as text, PostgreSQL as the value.
    const report = typeof host?.lastHeartbeat === "string" ? JSON.parse(host.lastHeartbeat) : host?.lastHeartbeat;
    return { lastHeartbeat: (report ?? null) as NonNullable<Parameters<typeof reportedSession>[0]>["lastHeartbeat"] };
  }

  /** Judges a change of people as `change` would, says which shares open and end, and changes nothing. */
  async changePlan(caller: KeyCaller, teamId: string, body: unknown): Promise<{ plan: TeamMembersPlan; used: HeldPermission }> {
    const { used, organizationId } = await this.writing(caller);
    const { add, remove } = parseChange(body);
    const { team } = await this.managed(caller.key.userId, organizationId, teamId);
    const people: TeamPersonResult[] = [];
    for (const [action, userIds] of [["remove", remove], ["add", add]] as const) {
      for (const userId of userIds) people.push(judge(action, userId, caller.key.userId, await this.standing(organizationId, teamId, userId)));
    }
    const leaving = new Set(people.flatMap(({ userId, outcome }) => (outcome === "removed" ? [userId] : [])));
    const shares = await this.liveShares(teamId);
    const joins = people.some(({ outcome }) => outcome === "added");
    return {
      plan: {
        team: { id: teamId, name: team }, people,
        opens: countShares(joins ? shares.filter(({ grantedBy }) => !leaving.has(grantedBy)) : []),
        ends: countShares(shares.filter(({ grantedBy }) => leaving.has(grantedBy))),
        sharingOn: await this.deps.sharingOn().catch(() => false),
      },
      used,
    };
  }

  /**
   * Removes first, then adds, one person at a time. One who fails does not stop the others, and nothing already done is
   * undone: the answer says what became of each.
   */
  async change(caller: KeyCaller, teamId: string, body: unknown): Promise<{ team: { id: string; name: string }; results: TeamPersonResult[]; used: HeldPermission }> {
    const { used, organizationId } = await this.writing(caller);
    const { add, remove } = parseChange(body);
    const { team } = await this.managed(caller.key.userId, organizationId, teamId);
    const user = await this.deps.userOf(caller.key.userId);
    const results: TeamPersonResult[] = [];
    for (const [action, userIds] of [["remove", remove], ["add", add]] as const) {
      for (const userId of userIds) results.push(await this.changeOne(caller, organizationId, user, teamId, action, userId));
    }
    return { team: { id: teamId, name: team }, results, used };
  }

  private async changeOne(caller: KeyCaller, organizationId: string, user: User | null, teamId: string, action: "add" | "remove", userId: string): Promise<TeamPersonResult> {
    const callerId = caller.key.userId;
    let name: string | null = null;
    const work = async (): Promise<TeamPersonResult> => {
      const { used } = await this.writing(caller);
      await this.managed(callerId, organizationId, teamId);
      const judged = judge(action, userId, callerId, await this.standing(organizationId, teamId, userId));
      name = judged.name;
      if (judged.outcome !== "added" && judged.outcome !== "removed") return judged;
      const { member, changed, reference } = await this.deps.teams[action](callerId, { teamId, userId });
      // Somebody else put them there in the same moment.
      if (!changed) return { userId, name, outcome: action === "add" ? "already-in-team" : "not-in-team" };
      const done = action === "add" ? "team.member_add" : userId === callerId ? "team.member_leave" : "team.member_remove";
      // Named a manager between the check and the removal: it happened, so it is said.
      const wasManager = action === "remove" && member.manager ? { manager: true as const } : {};
      await this.record(caller, user, used, { action: done, targetType: "user", targetId: userId, targetLabel: member.email ?? userId }, { ...reference, ...wasManager });
      return { ...judged, ...wasManager };
    };
    try {
      return await this.deps.exclusively(organizationId, work);
    } catch (error) {
      if (error instanceof AppException) {
        if (action === "remove" && error.code === TEAM_MEMBER_NOT_FOUND) return { userId, name, outcome: "not-in-team" };
        return { userId, name, outcome: "refused", code: error.code };
      }
      logger.error(`Changing a member of team ${teamId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return { userId, name, outcome: "failed", code: "INTERNAL_ERROR" };
    }
  }
}

function countShares(shares: { resourceType: string; level: string }[]): ShareCount {
  const count = { hosts: 0, sessions: 0, workflows: 0, typing: 0, running: 0 };
  for (const { resourceType, level } of shares) {
    if (resourceType === "workflow") count.workflows += 1;
    else if (resourceType === "session") count.sessions += 1;
    else count.hosts += 1;
    if (level === "operate") count.typing += 1;
    if (level === "run") count.running += 1;
  }
  return count;
}
