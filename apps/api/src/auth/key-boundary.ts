import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { bearer, parseRoles } from "better-auth/plugins";
import { API_KEY_FORBIDDEN } from "@podosoft/podokit-contracts";
import { presentedApiKey } from "./api-key-policy";
import { actsForPerson, madeInvitation, steerInvitation, takeActingSession } from "./key-acting";
import { beforePersonInvites, mayAcceptInvitation } from "./key-invitations";
import { clientAddressOf } from "../core/client-address";

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

const [cookieOfBearer] = bearer({ requireSignature: true }).hooks.before;

/**
 * Who sends this request, in a before-hook.
 *
 * ⚠ `getSessionFromCtx` ALONE SEES ONLY A COOKIE HERE. Better Auth's bearer plugin makes a cookie of a session token, but the
 * endpoint gets it, not the hooks before it. So its hook is run here too, with the options `auth.ts` gives it. The endpoint
 * then takes the very session found here, which stays in the context.
 */
async function sessionInHook(ctx: HookContext): ReturnType<typeof getSessionFromCtx> {
  const made: unknown = cookieOfBearer.matcher(ctx) ? await cookieOfBearer.handler({ ...ctx, returnHeaders: false }) : undefined;
  const { headers } = (made as { context?: { headers?: Headers } } | undefined)?.context ?? {};
  return getSessionFromCtx(headers ? { ...ctx, headers } : ctx);
}

/**
 * The auth router's paths an API key may still call. Everything else under it is
 * for a person's own session.
 *
 * - `/get-session`: answered by the key gate itself with the key's own synthetic
 *   session, so a key holder can see whose key it is. It hands over no session.
 *
 * Nothing else is left open on purpose: the router makes, extends and hands over
 * sessions (sign-in, the phone and desktop hand-offs, token routes), manages keys,
 * passwords, factors and organizations, and none of that is for a credential
 * that stands in for a person's session. A key that could trade itself for a
 * session would outlive its own revocation and lose its tier.
 */
const OPEN_TO_KEYS = new Set(["/get-session"]);

/**
 * Refuses every request that presents an API key on the auth router, except the
 * paths above. It must be registered AFTER the key gate (which validates the key
 * and answers 401 for a bad one) so the gate's own, more specific refusals keep
 * their reasons. One place, so a route added later is closed by default.
 *
 * Its second hook, and the one after, are for this server's own calls and never for a request: `key-acting.ts`.
 * Its third refuses an invitation that a key made once the permission it was made with is over, and its fourth takes such
 * a one out of the way of a person who invites: `key-invitations.ts`.
 */
export function keyBoundaryPlugin(): BetterAuthPlugin {
  return {
    id: "pdmux-key-boundary",
    hooks: {
      before: [
        {
          matcher: (ctx) => presentedApiKey(ctx.headers) !== null && !OPEN_TO_KEYS.has(ctx.path ?? ""),
          handler: createAuthMiddleware(async () => {
            throw new APIError("FORBIDDEN", {
              code: API_KEY_FORBIDDEN,
              message: "API keys cannot manage keys, passwords, email, two-factor, passkeys, or sessions, or read session tokens.",
              details: { reason: "account-management" },
            });
          }),
        },
        {
          matcher: (ctx) => actsForPerson(ctx),
          handler: createAuthMiddleware(async (ctx) => {
            // The one object Better Auth shares between a call's hooks and its endpoint, which reads the session from it.
            const session = takeActingSession(ctx);
            if (!session) return;
            steerInvitation(ctx);
            ctx.context.session = session as typeof ctx.context.session;
          }),
        },
        {
          matcher: (ctx) => ctx.path === "/organization/accept-invitation",
          handler: createAuthMiddleware(async (ctx) => {
            const { invitationId } = (ctx.body ?? {}) as { invitationId?: unknown };
            // Better Auth itself refuses it.
            if (typeof invitationId !== "string") return;
            // ⚠ ASKED WITHOUT A SESSION TOO, for nobody: should Better Auth then find one that was not found here, a key's
            // invitation is still refused.
            if (await mayAcceptInvitation(invitationId, (await sessionInHook(ctx))?.user.id ?? "")) return;
            // As for an invitation that ended.
            throw new APIError("BAD_REQUEST", { code: "INVITATION_NOT_FOUND", message: "Invitation not found" });
          }),
        },
        {
          matcher: (ctx) => ctx.path === "/organization/invite-member" && madeInvitation(ctx) === null,
          handler: createAuthMiddleware(async (ctx) => {
            const { email, role, resend, organizationId: named } = (ctx.body ?? {}) as Record<string, unknown>;
            const session = await sessionInHook(ctx);
            const organizationId = named || (session?.session as { activeOrganizationId?: unknown } | undefined)?.activeOrganizationId;
            // Better Auth itself refuses all of these.
            if (!session || typeof email !== "string" || typeof organizationId !== "string" || (typeof role !== "string" && !Array.isArray(role))) return;
            await beforePersonInvites({ inviterId: session.user.id, organizationId, email, role: parseRoles(role), resend: resend === true, clientAddress: clientAddressOf(ctx.headers) ?? null });
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) => madeInvitation(ctx) !== null,
          handler: createAuthMiddleware(async (ctx) => {
            const invitation = madeInvitation(ctx);
            const { returned } = ctx.context;
            if (!invitation || typeof returned !== "object" || returned === null || !("id" in returned)) return;
            const { id, ...rest } = returned;
            invitation.stored = String(id);
            return rest;
          }),
        },
      ],
    },
  };
}
