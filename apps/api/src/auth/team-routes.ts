import { Elysia, t } from "elysia";
import { apiKeyAllowsOrganization, apiKeyForbidden } from "./api-key-policy";
import type { MembershipAudit } from "./membership-audit";
import type { AuthService, AuthSession } from "./auth.service";
import type { TeamCandidate, TeamChange, TeamMemberView, TeamService, TeamView } from "./org-teams";

export interface TeamRouteOptions {
  auth: Pick<AuthService, "requireSession">;
  /** Throws while organizations or teams are turned off. */
  assertEnabled: () => Promise<void>;
  teams: TeamService;
  /** Records a change in the audit log, when one is installed. */
  audit: MembershipAudit;
}

const idSchema = t.String({ minLength: 1, maxLength: 255 });
const personSchema = t.Object({ teamId: idSchema, userId: idSchema });

/** The caller's teams and their members. Every route needs a session and answers 404 while teams are off. */
export function teamRoutes({ auth, assertEnabled, teams, audit }: TeamRouteOptions) {
  const sessionOf = async (request: Request): Promise<AuthSession> => {
    await assertEnabled();
    return auth.requireSession(request);
  };
  // An API key made in an organization reaches only that organization's teams.
  const teamSessionOf = async (request: Request, teamId: string): Promise<AuthSession> => {
    const session = await sessionOf(request);
    if (session.apiKey?.organizationId && !apiKeyAllowsOrganization(session.apiKey, await teams.organizationOf(teamId))) {
      throw apiKeyForbidden("organization");
    }
    return session;
  };
  const record = async (request: Request, session: AuthSession, action: string, change: TeamChange): Promise<void> => {
    if (!change.changed) return;
    const { userId, email } = change.member;
    await audit(request, session, { action, userId, email, details: { ...change.reference } });
  };

  return new Elysia({ name: "podokit.auth.teams" })
    .get("/account/teams", async ({ request }): Promise<TeamView[]> => {
      const { user, apiKey } = await sessionOf(request);
      return (await teams.list(user.id)).filter(({ organizationId }) => apiKeyAllowsOrganization(apiKey, organizationId));
    }, {
      detail: {
        tags: ["account"],
        summary: "List your teams",
        description: "The teams you are in, and every team of the organizations you manage, with what you may do in each.",
      },
    })
    .get("/account/team-members", async ({ request, query }): Promise<TeamMemberView[]> =>
      teams.members((await teamSessionOf(request, query.teamId)).user.id, query.organizationId, query.teamId), {
      query: t.Object({ organizationId: idSchema, teamId: idSchema }),
      detail: { tags: ["account"], summary: "List the members of an organization team" },
    })
    .get("/account/team-candidates", async ({ request, query }): Promise<TeamCandidate[]> =>
      teams.candidates((await teamSessionOf(request, query.teamId)).user.id, query.teamId, query.search ?? ""), {
      query: t.Object({ teamId: idSchema, search: t.Optional(t.String({ maxLength: 255 })) }),
      detail: {
        tags: ["account"],
        summary: "Find organization members to add to a team",
        description: "Members of the team's organization who are not in the team, by part of their name or email. " +
          "Needs to manage the team.",
      },
    })
    .post("/account/team-member", async ({ request, body, set }): Promise<TeamMemberView> => {
      const session = await teamSessionOf(request, body.teamId);
      const change = await teams.add(session.user.id, body);
      await record(request, session, "team.member_add", change);
      set.status = 201;
      return change.member;
    }, {
      body: personSchema,
      detail: {
        tags: ["account"],
        summary: "Add an organization member to a team",
        description: "Needs to manage the team, as an owner, admin, or manager of the organization or as a manager of the team.",
      },
    })
    .delete("/account/team-member", async ({ request, query, set }): Promise<void> => {
      const session = await teamSessionOf(request, query.teamId);
      const change = await teams.remove(session.user.id, query);
      const leaving = session.user.id === query.userId;
      await record(request, session, leaving ? "team.member_leave" : "team.member_remove", change);
      set.status = 204;
    }, {
      query: personSchema,
      detail: {
        tags: ["account"],
        summary: "Remove a team member, or leave a team",
        description: "A team manager removes ordinary members; removing a manager needs an organization role that manages teams. " +
          "Name yourself to leave.",
      },
    })
    .put("/account/team-manager", async ({ request, body }): Promise<TeamMemberView> => {
      const { manager, ...person } = body;
      const session = await teamSessionOf(request, person.teamId);
      const change = await teams.setManager(session.user.id, person, manager);
      await record(request, session, manager ? "team.manager_add" : "team.manager_remove", change);
      return change.member;
    }, {
      body: t.Object({ teamId: idSchema, userId: idSchema, manager: t.Boolean() }),
      detail: {
        tags: ["account"],
        summary: "Choose or dismiss a team manager",
        description: "Needs an organization role that manages teams. The person must be in the team.",
      },
    });
}
