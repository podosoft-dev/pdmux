import { Elysia } from "elysia";

import { AppException } from "../common/app-exception";
import { assertCanManageFleet, resolveScopeId } from "../fleet/session-scope";
import { audit, sessionFor } from "../pdmux/pdmux.http";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import type { AiInput, WorkflowAisService } from "./workflow-ais.service";

/** A body as its fields; what each may be, the service says by name (`AI_INVALID`). */
function bodyOf(body: unknown, more: readonly string[] = []): AiInput & { confirm?: unknown } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new AppException("VALIDATION_ERROR", "The body is an object", 400);
  const extra = Object.keys(body).filter((field) => !["key", "kind", "label", "enabled", "spec", "confirm", ...more].includes(field));
  if (extra.length > 0) throw new AppException("VALIDATION_ERROR", `Unknown fields: ${extra.slice(0, 8).join(", ").slice(0, 200)}`, 400);
  return body;
}

/** `confirm` is true or it is not given; anything else would be read as a yes or a no that nobody said. */
function confirmed(value: unknown): boolean {
  if (value === undefined) return false;
  if (value !== true && value !== "true") throw new AppException("VALIDATION_ERROR", "confirm is true, or left out", 400);
  return true;
}

/**
 * The scope's AIs: everyone reads them, as the workflow editor offers them. Changing them is the fleet administrators', like the AI
 * programs: another model is another bill.
 */
export function workflowAisRoutes(pdmux: PdmuxServices, ais: () => WorkflowAisService) {
  return new Elysia({ name: "pdmux.ais.http" })
    .get("/ais", async ({ request }) => {
      const session = await sessionFor(pdmux, request);
      return { ais: await ais().list(resolveScopeId(session)) };
    })
    .get("/ais/:key/uses", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      return ais().uses(resolveScopeId(session), params.key);
    })
    .post("/ais", async ({ request, body, set }) => {
      const session = await sessionFor(pdmux, request);
      assertCanManageFleet(session);
      const { confirm: _confirm, ...input } = bodyOf(body);
      const { change: _change, ...made } = await audit(pdmux, request, session, "ai.create", () => ais().create(resolveScopeId(session), input, session.user.id),
        ({ ai, change }) => ({ type: "ai", id: ai.id, label: ai.key, metadata: { ...change } }));
      set.status = 201;
      return made;
    })
    .post("/ais/:key/rested", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      assertCanManageFleet(session);
      return audit(pdmux, request, session, "ai.rested", () => ais().rested(resolveScopeId(session), params.key), ({ id, key, hosts }) => ({ type: "ai", id, label: key, metadata: { hosts } }));
    })
    .put("/ais/:key", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      assertCanManageFleet(session);
      const { confirm, ...input } = bodyOf(body, ["revision"]);
      const { ai } = await audit(pdmux, request, session, "ai.update", () => ais().update(resolveScopeId(session), params.key, input, session.user.id, confirmed(confirm)),
        (result) => ({ type: "ai", id: result.ai.id, label: result.ai.key, metadata: { ...result.change } }));
      return { ai };
    })
    .delete("/ais/:key", async ({ request, params, query }) => {
      const session = await sessionFor(pdmux, request);
      assertCanManageFleet(session);
      const { change: _change, ...gone } = await audit(pdmux, request, session, "ai.delete", () => ais().remove(resolveScopeId(session), params.key, session.user.id, confirmed(query.confirm)),
        (result) => ({ type: "ai", id: result.id, label: result.key, metadata: { ...result.change, lists: result.lists } }));
      return gone;
    });
}
