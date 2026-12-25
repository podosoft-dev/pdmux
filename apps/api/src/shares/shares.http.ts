import { Elysia } from "elysia";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import type { AuthSession } from "../auth/auth.service";
import { MEMBERSHIPS } from "../auth/memberships";
import type { AppContext, AppPlugin, ServiceKey } from "../core/services";
import { teamSharingEnabled } from "../fleet/team-sharing-enabled";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { SharesService, type ShareActor } from "./shares.service";

/**
 * The share management API, for a signed-in person, and for an API key of theirs with the extra permission
 * `teams:share` (`SharesService.manage`). With the switch off, and for any other key, every route is 404. A key is
 * never given `/shares/sessions`, which is what others shared with its person.
 *
 * - `GET /shares?teamId=` the shares of a team the caller is in, and whether the caller may revoke them all
 * - `GET /shares/mine` what the caller has shared
 * - `GET /shares/resources` the caller's personal hosts and workflows, which are what they may share
 * - `POST /shares` `{ resourceType, hostId | workflowId, sessionKey?, teamId, level?, confirmOperate? }`;
 *   sharing the same resource to the same team again changes the level
 * - `PATCH /shares/:shareId` `{ level, confirmOperate? }`, the owner only
 * - `DELETE /shares/:shareId` the owner, or a manager of the share's team
 */

const built = new WeakMap<object, SharesService>();

/** A service registered here is used as it is (tests give their own); otherwise one is built from PDMUX. */
export const SHARES = Symbol("shares") as ServiceKey<SharesService>;

/** One service per server, subscribed once to PodoKit's membership changes. */
export function sharesFor(context: AppContext, services: PdmuxServices): SharesService {
  const given = context.services.tryResolve(SHARES);
  if (given) return given;
  const known = built.get(context.services);
  if (known) return known;
  const memberships = context.services.tryResolve(MEMBERSHIPS);
  const shares = new SharesService({
    get dataSource() {
      return services.dataSource;
    },
    memberships: () => memberships,
    enabled: teamSharingEnabled,
    audit: (entry) => services.audit.record({ ...entry, ip: null }),
    permissions: () => services.keyPermissions,
  } as ConstructorParameters<typeof SharesService>[0]);
  memberships?.onChange((change) => shares.membershipChanged(change));
  built.set(context.services, shares);
  return shares;
}

export function actorOf(session: AuthSession): ShareActor {
  return {
    userId: session.user.id,
    name: typeof session.user.name === "string" ? session.user.name : null,
    email: typeof session.user.email === "string" ? session.user.email : null,
  };
}

export const sharesHttpPlugin: AppPlugin = (context) => {
  const services = context.services.resolve(PDMUX);
  const shares = sharesFor(context, services);
  // Absent only in a test that builds these routes without the rest of the server.
  services.mcp?.setShareTools(shares);
  const session = (request: Request): Promise<AuthSession> => services.auth.requireSession(request);
  return new Elysia({ name: "pdmux.shares" })
    // The same guards as the routes of the plugin that mounts this one, which do not reach a mounted plugin's routes.
    .onBeforeHandle(() => services.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .get("/shares", async ({ request, query }) => shares.ofTeam(await session(request), typeof query.teamId === "string" ? query.teamId : ""))
    .get("/shares/mine", async ({ request }) => shares.mine(await session(request)))
    .get("/shares/resources", async ({ request }) => shares.resources(await session(request)))
    // The terminal session picker's sessions shared on their own (`SharedSession`); the whole hosts are in `GET /hosts`.
    .get("/shares/sessions", async ({ request }) => {
      const caller = await session(request);
      await shares.person(caller);
      return { sessions: await shares.sharedSessions(caller) };
    })
    .post("/shares", async ({ request, body, set }) => {
      const who = await session(request);
      const view = await shares.create(who, actorOf(who), body);
      set.status = 201;
      return view;
    })
    .patch("/shares/:shareId", async ({ request, params, body }) => {
      const who = await session(request);
      return shares.update(who, actorOf(who), params.shareId, body);
    })
    .delete("/shares/:shareId", async ({ request, params }) => {
      const who = await session(request);
      return shares.revoke(who, actorOf(who), params.shareId);
    });
};
