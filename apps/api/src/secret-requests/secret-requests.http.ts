import { JOBS } from "@podosoft/podokit-runtime";
import { Elysia } from "elysia";

import { apiKeyOfSession } from "../auth/api-key-policy";
import type { AuthSession } from "../auth/auth.service";
import { signedInThroughApp } from "../auth/session-client";
import { AppException } from "../common/app-exception";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import type { AppContext, AppPlugin, ServiceKey, ServiceRegistry } from "../core/services";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { secretRequests } from "./secret-requests-server";
import type { RecordSecretRequest, SecretRequestsService } from "./secret-requests.service";

/** Every route of the plugin, for the API contract. */
export const SECRET_REQUEST_HTTP_ROUTES = ["GET /secret-requests/:id", "POST /secret-requests/:id/value", "POST /secret-requests/:id/choices"] as const;

export const SECRET_REQUESTS = Symbol("secret-requests") as ServiceKey<SecretRequestsService>;

/** Gives the routes and the MCP tools the service, and starts its cleaning. The desktop app has none. */
export function configureSecretRequests(services: ServiceRegistry, pdmux: PdmuxServices): void {
  const requests = secretRequests(pdmux, services);
  if (!requests) return;
  services.register(SECRET_REQUESTS, requests);
  pdmux.mcp.setSecretRequestTools(requests);
  services.onStart(() => requests.start(services.resolve(JOBS)));
}

/** ⚠ JSON ONLY: a form of another site can send every other type with the person's cookie. */
function jsonOf(request: Request, body: unknown): unknown {
  return /^application\/json\s*(?:;|$)/i.test(request.headers.get("content-type") ?? "") ? body : null;
}

/** ⚠ SIGNED IN AS THEMSELVES, ON THE WEB: no key, not the phone app, and no administrator who opened somebody else's account. */
function assertThemselves(session: AuthSession): void {
  const { impersonatedBy } = session.session as { impersonatedBy?: unknown };
  const opened = impersonatedBy !== undefined && impersonatedBy !== null && impersonatedBy !== "";
  if (session.apiKey || apiKeyOfSession(session) || signedInThroughApp(session) || opened) {
    throw new AppException("SECRET_REQUEST_PERSON_REQUIRED", "Sign in on the web as yourself to enter a secret value", 403);
  }
}

/**
 * The page on which a person enters a value that an AI asked for (docs/CONTRACTS.md C12). The person comes first in every
 * route, so that nobody else learns whether a request exists.
 */
export const secretRequestsPlugin: AppPlugin = (context: AppContext) => {
  const services: PdmuxServices = context.services.resolve(PDMUX);
  const requests = context.services.tryResolve(SECRET_REQUESTS);
  const asking = async (request: Request): Promise<{ requests: SecretRequestsService; session: AuthSession }> => {
    const session = await services.auth.requireSession(request);
    if (!requests) throw new AppException("SECRET_REQUESTS_UNAVAILABLE", "The desktop app has no secret requests", 404);
    assertThemselves(session);
    return { requests, session };
  };
  const recorder = (request: Request, session: AuthSession): RecordSecretRequest => (action, target) => services.audit.recordRequest(action, request, session, target);
  return new Elysia({ name: "pdmux.secret-requests" })
    .onRequest(({ request, set }) => {
      if (new URL(request.url).pathname.includes("/secret-requests/")) set.headers["cache-control"] = "no-store";
    })
    .onBeforeHandle(() => services.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .get("/secret-requests/:id", async ({ request, params }) => {
      const { requests, session } = await asking(request);
      return requests.view(session.user.id, params.id);
    })
    .post("/secret-requests/:id/value", async ({ request, params, body }) => {
      const { requests, session } = await asking(request);
      return requests.store(session.user.id, params.id, jsonOf(request, body), recorder(request, session));
    })
    .post("/secret-requests/:id/choices", async ({ request, params, body }) => {
      const { requests, session } = await asking(request);
      return requests.choices(session.user.id, params.id, jsonOf(request, body), recorder(request, session));
    });
};
