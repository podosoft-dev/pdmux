import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { apiKeyOfSession } from "../auth/api-key-policy";
import { clientAddressOf } from "../core/client-address";
import { recordAudit, type AuditEntry } from "./audit-events";
import { failed, who, type AuditUser } from "./audit-request";

// Organization, invitation, and team changes through Better Auth's endpoints,
// with the action each records once it succeeds. Changes through the
// application's own /account routes are recorded there (auth/team-routes.ts).
export const ORGANIZATION_ACTIONS: Readonly<Record<string, string>> = {
  "/organization/create": "organization.create",
  "/organization/update": "organization.update",
  "/organization/delete": "organization.delete",
  "/organization/invite-member": "organization.invite",
  "/organization/cancel-invitation": "organization.invite_cancel",
  "/organization/accept-invitation": "organization.invite_accept",
  "/organization/reject-invitation": "organization.invite_reject",
  "/organization/remove-member": "organization.member_remove",
  "/organization/leave": "organization.member_leave",
  "/organization/update-member-role": "organization.member_role_change",
  "/organization/create-team": "team.create",
  "/organization/update-team": "team.update",
  "/organization/remove-team": "team.delete",
  "/organization/add-team-member": "team.member_add",
  "/organization/remove-team-member": "team.member_remove",
};

interface Named {
  id: string;
  name: string;
}
interface Team extends Named {
  organizationId: string;
}
interface Member {
  userId: string;
  organizationId: string;
  role: string;
}
interface Invitation {
  id: string;
  email: string;
  role: string | null;
  organizationId: string;
}

/** What the request was about, as far as its answer and the state before it tell. */
interface Subject {
  organization?: Named;
  organizationId?: string;
  team?: Team;
  invitation?: Invitation;
  userId?: string;
  role?: string | null;
  previousRole?: string;
}

/** State a request changes or deletes, read before its endpoint runs. */
interface Before {
  team?: Team;
  alreadyInTeam?: boolean;
  role?: string;
}

// Better Auth copies its context for every endpoint call and hands that copy to
// its hooks as well, so it identifies the request.
const before = new WeakMap<object, Before>();

const READ_BEFORE: ReadonlySet<string> = new Set([
  "/organization/remove-team",
  "/organization/add-team-member",
  "/organization/update-member-role",
]);

interface Body {
  teamId?: string;
  userId?: string;
  memberId?: string;
}

/** The subject of a successful request, or null when it changed nothing. */
function subjectOf(path: string, body: Body, returned: unknown, earlier: Before): Subject | null {
  switch (path) {
    case "/organization/create":
    case "/organization/update":
    case "/organization/delete": {
      const organization = returned as Named | null;
      return organization ? { organization, organizationId: organization.id } : null;
    }
    case "/organization/invite-member":
    case "/organization/cancel-invitation": {
      const invitation = returned as Invitation | null;
      return invitation ? { invitation, organizationId: invitation.organizationId, role: invitation.role } : null;
    }
    case "/organization/accept-invitation":
    case "/organization/reject-invitation": {
      const { invitation } = returned as { invitation: Invitation | null };
      return invitation ? { invitation, organizationId: invitation.organizationId, role: invitation.role } : null;
    }
    case "/organization/remove-member": {
      const { member } = returned as { member: Member };
      return { userId: member.userId, organizationId: member.organizationId, role: member.role };
    }
    case "/organization/leave": {
      const member = returned as Member;
      return { userId: member.userId, organizationId: member.organizationId, role: member.role };
    }
    case "/organization/update-member-role": {
      const member = returned as Member;
      if (member.role === earlier.role) return null;
      return {
        userId: member.userId,
        organizationId: member.organizationId,
        role: member.role,
        ...(earlier.role === undefined ? {} : { previousRole: earlier.role }),
      };
    }
    case "/organization/create-team":
    case "/organization/update-team": {
      const team = returned as Team | null;
      return team ? { team, organizationId: team.organizationId } : null;
    }
    case "/organization/remove-team":
      return earlier.team ? { team: earlier.team, organizationId: earlier.team.organizationId } : null;
    case "/organization/add-team-member":
    case "/organization/remove-team-member":
      if (earlier.alreadyInTeam) return null;
      return {
        ...(body.userId === undefined ? {} : { userId: body.userId }),
        ...(body.teamId === undefined ? {} : { team: { id: body.teamId, name: "", organizationId: "" } }),
      };
    default:
      return null;
  }
}

type Hooks = NonNullable<BetterAuthPlugin["hooks"]>;

/** The audit plugin's hooks for organizations and teams. */
export function organizationAuditHooks(enabled: () => Promise<boolean>): Required<Hooks> {
  return {
    before: [
      {
        matcher: (context) => READ_BEFORE.has(context.path ?? ""),
        handler: createAuthMiddleware(async (ctx) => {
          const body = (ctx.body ?? {}) as Body;
          const { adapter } = ctx.context;
          try {
            if (!(await enabled())) return;
            const earlier: Before = {};
            if (ctx.path === "/organization/remove-team" && body.teamId) {
              const team = await adapter.findOne<Team>({ model: "team", where: [{ field: "id", value: body.teamId }] });
              if (team) earlier.team = team;
            } else if (ctx.path === "/organization/add-team-member" && body.teamId && body.userId) {
              earlier.alreadyInTeam = Boolean(await adapter.findOne({
                model: "teamMember",
                where: [{ field: "teamId", value: body.teamId }, { field: "userId", value: body.userId }],
              }));
            } else if (ctx.path === "/organization/update-member-role" && body.memberId) {
              const member = await adapter.findOne<Member>({ model: "member", where: [{ field: "id", value: body.memberId }] });
              if (member) earlier.role = member.role;
            }
            before.set(ctx.context, earlier);
          } catch {
            // The entry then misses that detail; the request itself goes ahead.
          }
        }),
      },
    ],
    after: [
      {
        matcher: (context) => Boolean(context.path && ORGANIZATION_ACTIONS[context.path]),
        handler: createAuthMiddleware(async (ctx) => {
          const action = ORGANIZATION_ACTIONS[ctx.path];
          if (!action || failed(ctx.context.returned) || !(await enabled())) return;
          const subject = subjectOf(ctx.path, (ctx.body ?? {}) as Body, ctx.context.returned, before.get(ctx.context) ?? {});
          if (!subject) return;

          const { adapter, internalAdapter } = ctx.context;
          // A failed lookup leaves the entry without that name; it never fails the request.
          const find = async <Row>(model: string, id: string | undefined): Promise<Row | null> => {
            if (!id) return null;
            try {
              return await adapter.findOne<Row>({ model, where: [{ field: "id", value: id }] });
            } catch {
              return null;
            }
          };
          const team = subject.team && !subject.team.name
            ? ((await find<Team>("team", subject.team.id)) ?? subject.team)
            : subject.team;
          const organizationId = subject.organizationId ?? (team?.organizationId || undefined);
          const organization = subject.organization ?? (await find<Named>("organization", organizationId));
          let person: AuditUser | null = null;
          if (subject.userId) {
            person = { id: subject.userId };
            try {
              person = (await internalAdapter.findUserById(subject.userId)) ?? person;
            } catch {
              // As above.
            }
          }

          const target: Pick<AuditEntry, "targetType" | "targetId" | "targetLabel"> = person
            ? { targetType: "user", targetId: person.id, targetLabel: person.email ?? person.id }
            : subject.invitation
              ? { targetType: "invitation", targetId: subject.invitation.id, targetLabel: subject.invitation.email }
              : team
                ? { targetType: "team", targetId: team.id, targetLabel: team.name }
                : { targetType: "organization", targetId: organizationId ?? null, targetLabel: organization?.name ?? null };
          // Some of these endpoints look the session up themselves and do not leave it in the context.
          const session = ctx.context.session ?? (await getSessionFromCtx(ctx).catch(() => null));
          const key = apiKeyOfSession(session);
          await recordAudit({
            action,
            ...who(session?.user),
            ...target,
            ip: clientAddressOf(ctx.headers) ?? null,
            metadata: {
              ...(organizationId ? { organizationId } : {}),
              ...(organization ? { organization: organization.name } : {}),
              ...(team ? { teamId: team.id, team: team.name } : {}),
              ...(subject.role ? { role: subject.role } : {}),
              ...(subject.previousRole ? { previousRole: subject.previousRole } : {}),
              ...(key ? { apiKey: key } : {}),
            },
          });
        }),
      },
    ],
  };
}
