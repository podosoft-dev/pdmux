import { Elysia } from "elysia";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import { clientAddressOf } from "../core/client-address";
import type { AppContext, AppPlugin, ServiceKey } from "../core/services";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { keyInvitations, keyTeams } from "./key-teams-server";
import { invitationRoute } from "./key-invitations.http";
import type { KeyCaller, KeyTeamsService } from "./key-teams.service";

/**
 * Teams for a personal API key with the extra permission `teams:manage`. ⚠ KEYS ONLY: a signed-in person has the web app,
 * and Better Auth's own routes stay closed to every key (`auth/key-boundary.ts`).
 *
 * - `GET /people/organizations` the key's organization with its people, teams and waiting invitations
 * - `POST /people/teams` `{ name, confirm }`
 * - `PATCH /people/teams/:teamId/members` `{ add?, remove?, confirm }`, user ids, up to 20 together
 *
 * Without `confirm: true` the two writes answer 400 `TEAM_CONFIRMATION_REQUIRED` with what they would do in `details.plan`.
 */

/** A service registered here is used as it is (tests give their own). */
export const KEY_TEAMS = Symbol("key-teams") as ServiceKey<KeyTeamsService>;

/** As the switch answers when it is off: the desktop app has no teams. */
export function teamsUnavailable(): AppException {
  return new AppException("TEAMS_DISABLED", "This feature is disabled.", 404);
}

function callerOf(session: AuthSession, request: Request): KeyCaller {
  const { apiKey } = session;
  if (!apiKey) throw new AppException("API_KEY_REQUIRED", "This is for API keys. Signed in, use the web app.", 403);
  const { keyId, userId, tier, organizationId } = apiKey;
  return { key: { keyId, name: apiKey.name, userId, tier }, organizationId, clientAddress: clientAddressOf(request.headers) ?? null };
}

function confirmed(body: unknown): boolean {
  return typeof body === "object" && body !== null && "confirm" in body && body.confirm === true;
}

function confirmationRequired(plan: object): AppException {
  return new AppException("TEAM_CONFIRMATION_REQUIRED", "Nothing was done. Send confirm: true once the person agreed to the plan.", 400, { plan });
}

export const keyTeamsHttpPlugin: AppPlugin = (context: AppContext) => {
  const services: PdmuxServices = context.services.resolve(PDMUX);
  const teams = context.services.tryResolve(KEY_TEAMS) ?? keyTeams(context.services, services);
  const invitations = keyInvitations(context.services, services);
  if (teams) services.mcp?.setTeamTools(teams, invitations);
  const asking = async (request: Request): Promise<{ teams: KeyTeamsService; caller: KeyCaller }> => {
    const caller = callerOf(await services.auth.requireSession(request), request);
    if (!teams) throw teamsUnavailable();
    return { teams, caller };
  };
  return new Elysia({ name: "pdmux.key-teams" })
    .onBeforeHandle(() => services.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .use(invitationRoute(invitations, async (request) => callerOf(await services.auth.requireSession(request), request)))
    .get("/people/organizations", async ({ request }) => {
      const { teams, caller } = await asking(request);
      return teams.organizations(caller);
    })
    .post("/people/teams", async ({ request, body, set }) => {
      const { teams, caller } = await asking(request);
      if (!confirmed(body)) throw confirmationRequired((await teams.createPlan(caller, body)).plan);
      const { team } = await teams.create(caller, body);
      set.status = 201;
      return { team };
    })
    .patch("/people/teams/:teamId/members", async ({ request, params, body }) => {
      const { teams, caller } = await asking(request);
      if (!confirmed(body)) throw confirmationRequired((await teams.changePlan(caller, params.teamId, body)).plan);
      const { team, results } = await teams.change(caller, params.teamId, body);
      return { team, results };
    });
};
