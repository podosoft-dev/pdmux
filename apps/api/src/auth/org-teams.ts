import type { SQL } from "bun";
import { AppException } from "@podosoft/podokit-contracts";
import { getOrgAdapter } from "better-auth/plugins";
import { endTeamMemberships } from "./membership-cleanup";
import type { MembershipChange } from "./memberships";
import { organizationRoleNames, organizationRolesAllow, readOrganizationRoles } from "./org-members";

export const TEAM_NOT_FOUND = "TEAM_NOT_FOUND" as const;
export const TEAM_FORBIDDEN = "TEAM_FORBIDDEN" as const;
export const TEAM_MEMBER_NOT_FOUND = "TEAM_MEMBER_NOT_FOUND" as const;
export const TEAM_MEMBER_NOT_IN_ORGANIZATION = "TEAM_MEMBER_NOT_IN_ORGANIZATION" as const;
export const TEAMS_DISABLED = "TEAMS_DISABLED" as const;

/** How many organization members one search for someone to add returns. */
export const TEAM_CANDIDATE_LIMIT = 20;

/** Teams need organizations as well; both switches must be on. */
export function assertTeamsEnabled(flags: { organization: boolean; teams: boolean }): void {
  if (!flags.organization || !flags.teams) {
    throw new AppException(TEAMS_DISABLED, "This feature is disabled.", 404);
  }
}

/** A team member with the user's name and email, as the team UI lists them. */
export interface TeamMemberView {
  id: string;
  teamId: string;
  userId: string;
  name: string;
  email: string;
  createdAt: string | Date | null;
  /** Whether they manage this team's members. */
  manager: boolean;
}

/** An organization member who can be added to a team. */
export interface TeamCandidate {
  userId: string;
  name: string;
  email: string;
}

/** A team a user is in or may manage, and what they may do in it. */
export interface TeamView {
  id: string;
  name: string;
  organizationId: string;
  organizationName: string;
  memberCount: number;
  /** The user is in the team. */
  member: boolean;
  /** The user manages the team's members. */
  manager: boolean;
  /** Add organization members, and remove ordinary members. */
  canManageMembers: boolean;
  /** Also choose and remove the team's managers. */
  canManageManagers: boolean;
}

/** Whether organization roles manage every team, as owner, admin, and manager do. */
export function managesEveryTeam(roles: readonly string[]): boolean {
  return organizationRolesAllow(roles, { member: ["update", "delete"], team: ["update"] });
}

/** A team and its organization, for messages and audit entries. */
export interface TeamReference {
  teamId: string;
  team: string;
  organizationId: string;
  organization: string;
}

interface TeamAccess extends TeamReference {
  /** The user is in the team. */
  member: boolean;
  canManageMembers: boolean;
  canManageManagers: boolean;
}

/** What a user may do in a team, or null when they are not a member of its organization. */
export async function readTeamAccess(sql: SQL, userId: string, teamId: string): Promise<TeamAccess | null> {
  const [row] = await sql<Array<{
    team: string;
    organizationId: string;
    organization: string;
    role: string | null;
    member: number;
    manager: number;
  }>>`
    SELECT t."name" AS "team", t."organizationId", o."name" AS "organization", m."role",
      CASE WHEN tm."id" IS NULL THEN 0 ELSE 1 END AS "member",
      CASE WHEN mgr."teamMemberId" IS NULL THEN 0 ELSE 1 END AS "manager"
    FROM "team" t
    JOIN "organization" o ON o."id" = t."organizationId"
    JOIN "member" m ON m."organizationId" = o."id" AND m."userId" = ${userId}
    LEFT JOIN "teamMember" tm ON tm."teamId" = t."id" AND tm."userId" = m."userId"
    LEFT JOIN "team_manager" mgr ON mgr."teamMemberId" = tm."id"
    WHERE t."id" = ${teamId}
  `;
  if (!row) return null;
  const canManageManagers = managesEveryTeam(organizationRoleNames(row.role));
  return {
    teamId,
    team: row.team,
    organizationId: row.organizationId,
    organization: row.organization,
    member: row.member === 1,
    canManageMembers: canManageManagers || row.manager === 1,
    canManageManagers,
  };
}

/** Better Auth's writes to a team, which keep its member count and uniqueness key right. */
export interface TeamStore {
  findOrCreateTeamMember(member: { teamId: string; userId: string }): Promise<unknown>;
  removeTeamMember(member: { teamId: string; userId: string }): Promise<unknown>;
}

/**
 * The organization adapter of a Better Auth instance. The type of its context
 * depends on the instance's options, which the adapter's team writes do not read.
 */
export async function betterAuthTeamStore(auth: { $context: Promise<unknown> }): Promise<TeamStore> {
  return getOrgAdapter((await auth.$context) as Parameters<typeof getOrgAdapter>[0]);
}

export interface TeamServiceOptions {
  sql: SQL;
  store: () => Promise<TeamStore>;
  /** Receives every change once, after it was stored. */
  changed: (change: MembershipChange) => void;
}

interface TeamPerson {
  teamId: string;
  userId: string;
}

/** The person a request was about, and whether it changed anything. */
export interface TeamChange {
  member: TeamMemberView;
  changed: boolean;
  reference: TeamReference;
}

/**
 * Teams for the people in them, not only for organization managers. Better
 * Auth's team endpoints judge by the organization role alone, and its
 * `teamMember` rows take no field of the application's, so team managers live in
 * `team_manager` and their changes go through here. Owners, admins, and managers
 * of the organization may do everything; a team manager adds organization
 * members to their own team and removes ordinary members of it; anyone may leave.
 */
export class TeamService {
  constructor(private readonly options: TeamServiceOptions) {}

  /** The teams a user is in, and every team of the organizations whose teams they manage. */
  async list(userId: string): Promise<TeamView[]> {
    const rows = await this.options.sql<Array<{
      id: string;
      name: string;
      organizationId: string;
      organizationName: string;
      role: string | null;
      member: number;
      manager: number;
      memberCount: number | string;
    }>>`
      SELECT t."id", t."name", t."organizationId", o."name" AS "organizationName", m."role",
        CASE WHEN tm."id" IS NULL THEN 0 ELSE 1 END AS "member",
        CASE WHEN mgr."teamMemberId" IS NULL THEN 0 ELSE 1 END AS "manager",
        (
          SELECT count(*) FROM "teamMember" every_tm
          JOIN "member" every_m
            ON every_m."userId" = every_tm."userId" AND every_m."organizationId" = t."organizationId"
          WHERE every_tm."teamId" = t."id"
        ) AS "memberCount"
      FROM "member" m
      JOIN "organization" o ON o."id" = m."organizationId"
      JOIN "team" t ON t."organizationId" = o."id"
      LEFT JOIN "teamMember" tm ON tm."teamId" = t."id" AND tm."userId" = m."userId"
      LEFT JOIN "team_manager" mgr ON mgr."teamMemberId" = tm."id"
      WHERE m."userId" = ${userId}
      ORDER BY o."name", o."id", t."name", t."id"
    `;
    return rows.flatMap(({ role, member, manager, memberCount, ...team }) => {
      const canManageManagers = managesEveryTeam(organizationRoleNames(role));
      if (member !== 1 && !canManageManagers) return [];
      return [{
        ...team,
        memberCount: Number(memberCount),
        member: member === 1,
        manager: manager === 1,
        canManageMembers: canManageManagers || manager === 1,
        canManageManagers,
      }];
    });
  }

  /** The organization a team belongs to, or null when there is no such team. */
  async organizationOf(teamId: string): Promise<string | null> {
    const [team] = await this.options.sql<Array<{ organizationId: string }>>`
      SELECT "organizationId" FROM "team" WHERE "id" = ${teamId}
    `;
    return team?.organizationId ?? null;
  }

  /**
   * A team's members, for any member of its organization. Better Auth's
   * `list-team-members` answers only to members of the team itself. A team
   * outside the organization, or a caller who is not a member of it, gets
   * {@link TEAM_NOT_FOUND}.
   */
  async members(callerId: string, organizationId: string, teamId: string): Promise<TeamMemberView[]> {
    const access = await readTeamAccess(this.options.sql, callerId, teamId);
    if (access?.organizationId !== organizationId) throw teamNotFound();
    return this.readMembers(teamId);
  }

  /** Organization members who are not in the team, for someone who may add them. */
  async candidates(callerId: string, teamId: string, search: string): Promise<TeamCandidate[]> {
    const { organizationId } = await this.requireManager(callerId, teamId);
    const pattern = `%${search.trim().toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    const rows = await this.options.sql<TeamCandidate[]>`
      SELECT u."id" AS "userId", u."name", u."email"
      FROM "member" m
      JOIN "user" u ON u."id" = m."userId"
      WHERE m."organizationId" = ${organizationId}
        AND (lower(u."name") LIKE ${pattern} ESCAPE '\\' OR lower(u."email") LIKE ${pattern} ESCAPE '\\')
        AND NOT EXISTS (
          SELECT 1 FROM "teamMember" tm WHERE tm."teamId" = ${teamId} AND tm."userId" = m."userId"
        )
      ORDER BY u."email", u."id"
      LIMIT ${TEAM_CANDIDATE_LIMIT}
    `;
    return [...rows];
  }

  /** Adds an organization member to a team. Adding someone who is in it already changes nothing. */
  async add(callerId: string, { teamId, userId }: TeamPerson): Promise<TeamChange> {
    const access = await this.requireManager(callerId, teamId);
    const { organizationId } = access;
    if (!(await readOrganizationRoles(this.options.sql, userId, organizationId))) {
      throw notInOrganization();
    }
    const existing = await this.findMember(teamId, userId);
    if (existing) return { member: existing, changed: false, reference: referenceOf(access) };
    const store = await this.options.store();
    try {
      await store.findOrCreateTeamMember({ teamId, userId });
    } catch (error) {
      // Of two requests for the same person at once, PostgreSQL fails the later one.
      const added = await this.findMember(teamId, userId);
      if (!added) throw error;
      return { member: added, changed: false, reference: referenceOf(access) };
    }
    const member = await this.findMember(teamId, userId);
    if (!member) {
      // They left the organization meanwhile, so nothing else clears this row,
      // and it would put them back in the team if they ever return.
      await store.removeTeamMember({ teamId, userId });
      throw notInOrganization();
    }
    this.options.changed({ kind: "team-member-added", organizationId, teamId, userId });
    return { member, changed: true, reference: referenceOf(access) };
  }

  /** Removes someone from a team, or lets the caller leave it. */
  async remove(callerId: string, { teamId, userId }: TeamPerson): Promise<TeamChange> {
    const access = await readTeamAccess(this.options.sql, callerId, teamId);
    if (!access) throw teamNotFound();
    const leaving = callerId === userId;
    if (!leaving && !access.canManageMembers) throw teamForbidden();
    const target = await this.requireMember(teamId, userId);
    if (!leaving && target.manager && !access.canManageManagers) throw teamForbidden();
    await (await this.options.store()).removeTeamMember({ teamId, userId });
    try {
      await endTeamMemberships(this.options.sql, userId);
    } catch (error) {
      console.error("[auth] could not clear the active team of a removed team member:", error instanceof Error ? error.message : error);
    }
    this.options.changed({ kind: "team-member-removed", organizationId: access.organizationId, teamId, userId });
    return { member: target, changed: true, reference: referenceOf(access) };
  }

  /** Makes a team member a manager of the team, or an ordinary member again. */
  async setManager(callerId: string, { teamId, userId }: TeamPerson, manager: boolean): Promise<TeamChange> {
    const { sql, changed } = this.options;
    const access = await readTeamAccess(sql, callerId, teamId);
    if (!access) throw teamNotFound();
    if (!access.canManageManagers) throw teamForbidden();
    const target = await this.requireMember(teamId, userId);
    const rows = manager
      ? await sql<Array<{ teamMemberId: string }>>`
          INSERT INTO "team_manager" ("teamMemberId", "grantedBy") VALUES (${target.id}, ${callerId})
          ON CONFLICT ("teamMemberId") DO NOTHING RETURNING "teamMemberId"
        `
      : await sql<Array<{ teamMemberId: string }>>`
          DELETE FROM "team_manager" WHERE "teamMemberId" = ${target.id} RETURNING "teamMemberId"
        `;
    if (rows.length > 0) {
      changed({ kind: "team-manager-changed", organizationId: access.organizationId, teamId, userId });
    }
    return { member: { ...target, manager }, changed: rows.length > 0, reference: referenceOf(access) };
  }

  private async requireManager(callerId: string, teamId: string): Promise<TeamAccess> {
    const access = await readTeamAccess(this.options.sql, callerId, teamId);
    if (!access) throw teamNotFound();
    if (!access.canManageMembers) throw teamForbidden();
    return access;
  }

  private async requireMember(teamId: string, userId: string): Promise<TeamMemberView> {
    const member = await this.findMember(teamId, userId);
    if (!member) throw new AppException(TEAM_MEMBER_NOT_FOUND, "Not a member of this team", 404);
    return member;
  }

  private async findMember(teamId: string, userId: string): Promise<TeamMemberView | undefined> {
    return (await this.readMembers(teamId, userId))[0];
  }

  // A row counts only with a membership in the team's organization.
  private async readMembers(teamId: string, userId?: string): Promise<TeamMemberView[]> {
    const { sql } = this.options;
    const rows = await sql<Array<Omit<TeamMemberView, "manager"> & { manager: number }>>`
      SELECT tm."id", tm."teamId", tm."userId", u."name", u."email", tm."createdAt",
        CASE WHEN mgr."teamMemberId" IS NULL THEN 0 ELSE 1 END AS "manager"
      FROM "teamMember" tm
      JOIN "team" t ON t."id" = tm."teamId"
      JOIN "member" m ON m."organizationId" = t."organizationId" AND m."userId" = tm."userId"
      JOIN "user" u ON u."id" = tm."userId"
      LEFT JOIN "team_manager" mgr ON mgr."teamMemberId" = tm."id"
      WHERE tm."teamId" = ${teamId} ${userId === undefined ? sql`` : sql`AND tm."userId" = ${userId}`}
      ORDER BY u."email"
    `;
    return rows.map((row) => ({ ...row, manager: row.manager === 1 }));
  }
}

function referenceOf({ teamId, team, organizationId, organization }: TeamAccess): TeamReference {
  return { teamId, team, organizationId, organization };
}

function notInOrganization(): AppException {
  return new AppException(TEAM_MEMBER_NOT_IN_ORGANIZATION, "Only a member of the organization can join its teams", 400);
}

function teamNotFound(): AppException {
  return new AppException(TEAM_NOT_FOUND, "Team not found", 404);
}

function teamForbidden(): AppException {
  return new AppException(TEAM_FORBIDDEN, "You do not manage this team", 403);
}
