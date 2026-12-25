import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { API_KEY_FORBIDDEN } from "@podosoft/podokit-contracts";
import { presentedApiKey } from "./api-key-policy";
import { actsForPerson, takeActingSession } from "./key-acting";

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
 * Its second hook is for this server's own calls and never for a request: `key-acting.ts`.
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
            if (session) ctx.context.session = session as typeof ctx.context.session;
          }),
        },
      ],
    },
  };
}
