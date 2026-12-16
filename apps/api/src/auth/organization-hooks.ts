import type { SQL } from "bun";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import type { OrganizationOptions } from "better-auth/plugins";
import {
  endOrganization,
  endOrganizationMembership,
  endReceivedInvitations,
  endSentInvitations,
  endTeam,
  endTeamMemberships,
} from "./membership-cleanup";
import type { MembershipChange } from "./memberships";
import { alreadyMember, invitationNotFound, mayAddMember, organizationRoleNames, readOrganizationRoles } from "./org-members";

type OrganizationHooks = NonNullable<OrganizationOptions["organizationHooks"]>;

export interface OrganizationMembershipOptions {
  /** The application's database. */
  database: () => SQL;
  /** Receives every membership change once, after it was stored. */
  changed: (change: MembershipChange) => void;
}

/** The result of `/organization/leave`: the membership that ended. */
function endedMembership(value: unknown): { userId: string; organizationId: string } | null {
  if (typeof value !== "object" || value === null || value instanceof Error) return null;
  const { userId, organizationId } = value as { userId?: unknown; organizationId?: unknown };
  return typeof userId === "string" && typeof organizationId === "string" ? { userId, organizationId } : null;
}

/** The teams an invitation was for, stored as a comma-separated list. */
function invitedTeams(invitation: { teamId?: string | null }): string[] {
  return (invitation.teamId ?? "").split(",").map((id) => id.trim()).filter(Boolean);
}

/**
 * What the application does when Better Auth changes a membership: sessions stop
 * acting in an organization or team their user left, invitations that no longer
 * apply end, and `changed` is told.
 * `organizationHooks` covers everything except leaving an organization, which
 * has no hook of its own, so the plugin covers that.
 *
 * The change is already stored when this runs, so a cleanup that fails is logged
 * and the request succeeds. `REQUEST_IDENTITY` checks memberships on its own.
 */
export function organizationMembership(
  { database, changed }: OrganizationMembershipOptions,
): { organizationHooks: OrganizationHooks; plugin: BetterAuthPlugin } {
  const stored = async (change: MembershipChange, cleanup: (sql: SQL) => Promise<void>): Promise<void> => {
    try {
      await cleanup(database());
    } catch (error) {
      console.error(`[auth] could not clean up after ${change.kind}:`, error instanceof Error ? error.message : error);
    }
    changed(change);
  };
  const memberAdded = (userId: string, organizationId: string): Promise<void> =>
    stored({ kind: "member-added", organizationId, userId }, (sql) => endReceivedInvitations(sql, userId, organizationId));
  const memberRemoved = (userId: string, organizationId: string): Promise<void> =>
    stored({ kind: "member-removed", organizationId, userId }, (sql) => endOrganizationMembership(sql, userId, organizationId));

  // Adding someone who is in the team already stores nothing, but Better Auth
  // runs the hook all the same, with the team object the one before it got.
  const alreadyIn = new WeakSet<object>();

  return {
    organizationHooks: {
      // Also runs for the creator of a new organization.
      afterAddMember: ({ member }) => memberAdded(member.userId, member.organizationId),
      // Better Auth checks neither that the person is not a member yet nor that
      // whoever invited them still may, so an old invitation could add a second
      // membership or outlive the removal of an administrator.
      beforeAcceptInvitation: async ({ invitation, user }) => {
        const sql = database();
        const { organizationId, inviterId, role } = invitation;
        if (await readOrganizationRoles(sql, user.id, organizationId)) throw alreadyMember();
        const inviter = await readOrganizationRoles(sql, inviterId, organizationId);
        if (!inviter || !mayAddMember(inviter, organizationRoleNames(role), { invitation: ["create"] })) {
          throw invitationNotFound();
        }
      },
      afterAcceptInvitation: async ({ invitation, member }) => {
        const { organizationId, userId } = member;
        await memberAdded(userId, organizationId);
        for (const teamId of invitedTeams(invitation)) changed({ kind: "team-member-added", organizationId, teamId, userId });
      },
      afterUpdateMemberRole: async ({ member, previousRole }) => {
        if (member.role === previousRole) return;
        const { organizationId, userId } = member;
        await stored({ kind: "member-role-changed", organizationId, userId }, (sql) => endSentInvitations(sql, userId, organizationId));
      },
      afterRemoveMember: ({ member }) => memberRemoved(member.userId, member.organizationId),
      afterDeleteOrganization: ({ organization }) =>
        stored({ kind: "organization-deleted", organizationId: organization.id }, (sql) => endOrganization(sql, organization.id)),
      beforeAddTeamMember: async ({ teamMember, team }) => {
        try {
          const rows = await database()`
            SELECT "id" FROM "teamMember" WHERE "teamId" = ${teamMember.teamId} AND "userId" = ${teamMember.userId}
          `;
          if (rows.length > 0) alreadyIn.add(team);
        } catch {
          // Listeners then hear about a change that may not be one.
        }
      },
      afterAddTeamMember: async ({ teamMember, team, organization }) => {
        if (alreadyIn.has(team)) return;
        const organizationId = organization.id;
        const { teamId, userId } = teamMember;
        // Better Auth checks the membership before it stores this, so a removal
        // in between would leave a place in the team for when they come back.
        // This does nothing for someone who is still a member.
        await stored({ kind: "team-member-added", organizationId, teamId, userId }, (sql) =>
          endOrganizationMembership(sql, userId, organizationId));
      },
      afterRemoveTeamMember: ({ teamMember, organization }) =>
        stored(
          { kind: "team-member-removed", organizationId: organization.id, teamId: teamMember.teamId, userId: teamMember.userId },
          (sql) => endTeamMemberships(sql, teamMember.userId),
        ),
      afterDeleteTeam: ({ team, organization }) =>
        stored({ kind: "team-deleted", organizationId: organization.id, teamId: team.id }, (sql) => endTeam(sql, team.id)),
    },
    plugin: {
      id: "podokit-organization-leave",
      hooks: {
        after: [
          {
            matcher: (context) => context.path === "/organization/leave",
            handler: createAuthMiddleware(async (ctx) => {
              const left = endedMembership(ctx.context.returned);
              if (left) await memberRemoved(left.userId, left.organizationId);
            }),
          },
        ],
      },
    },
  };
}
