import { createHash, randomBytes } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod/v4";
import { SESSION_CLIENT_FIELD } from "./session-client";

const client = z.object({
  client_id: z.literal("pdmux-ios"),
  state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const challenge = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const authorize = client.extend({ code_challenge: challenge });
const exchange = client.extend({ code: challenge, code_verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/) });

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function grantKey(clientID: string, code: string, state: string, proof: string): string {
  return `mobile:${digest(JSON.stringify([clientID, code, state, proof]))}`;
}

export function mobileAuth(): BetterAuthPlugin {
  return {
    id: "pdmux-mobile",
    // ⚠ SET BY THE SERVER ONLY: the exchange below names the app on the session it makes, and nothing a client
    // sends writes it (`input: false`). Team sharing does not reach such a session (`session-client.ts`).
    // Better Auth's migration adds the column (`src/migrate.ts`).
    schema: { session: { fields: { [SESSION_CLIENT_FIELD]: { type: "string", required: false, input: false } } } },
    endpoints: {
      mobileAuthorize: createAuthEndpoint("/mobile/authorize", {
        method: "POST",
        body: authorize,
        use: [sessionMiddleware],
        requireHeaders: true,
      }, async (ctx) => {
        const { client_id, state, code_challenge } = ctx.body;
        const code = randomBytes(32).toString("base64url");
        const grant = await ctx.context.internalAdapter.createVerificationValue({
          identifier: grantKey(client_id, code, state, code_challenge),
          value: ctx.context.session.user.id,
          expiresAt: new Date(Date.now() + 90_000),
        });
        if (!grant) throw new APIError("INTERNAL_SERVER_ERROR");
        ctx.setHeader("Cache-Control", "no-store");
        return ctx.json({ code, state });
      }),
      mobileExchange: createAuthEndpoint("/mobile/token", {
        method: "POST",
        body: exchange,
      }, async (ctx) => {
        const { client_id, code, state, code_verifier } = ctx.body;
        const grant = await ctx.context.internalAdapter.consumeVerificationValue(
          grantKey(client_id, code, state, digest(code_verifier)),
        );
        if (!grant) throw new APIError("UNAUTHORIZED");
        const user = await ctx.context.internalAdapter.findUserById(grant.value);
        if (!user) throw new APIError("UNAUTHORIZED");
        const session = await ctx.context.internalAdapter.createSession(user.id, false, { [SESSION_CLIENT_FIELD]: client_id });
        if (!session) throw new APIError("INTERNAL_SERVER_ERROR");
        ctx.setHeader("Cache-Control", "no-store");
        // Better Auth's bearer plugin exposes the signed session in set-auth-token.
        await setSessionCookie(ctx, { user, session });
        return ctx.json({ expiresAt: session.expiresAt });
      }),
    },
  };
}
