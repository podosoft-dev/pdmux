import { asksBeforeNothing } from "@pdmux/core";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import { Elysia } from "elysia";

import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import type { AppPlugin } from "../core/services";
import { assertCanManageFleet, resolveScopeId } from "../fleet/session-scope";
import { readerTierOf, readsHostPaths, withoutTranscript } from "../hosts/host-view";
import { audit, sessionFor } from "../pdmux/pdmux.http";
import { PDMUX } from "../pdmux/pdmux.services";
import { isReadKey } from "../workflows/run-redaction";
import { dispatchForReadKey } from "./dispatch-redaction";
import type { MuxSessionDto } from "../terminal/dto/terminal-mux.dto";
import {
  LeaseRenewDto,
  SessionAutomationDto,
  SessionKeysDto,
  SessionLeaseDto,
  SessionSendDto,
  SessionStartDto,
  SessionTargetDto,
} from "./dto/session-dispatch.dto";
import type { DispatchRequest, SessionDispatch } from "./session-dispatch.entity";
import { isFinal, toView, type DispatchAction, type DispatchCaller, type DispatchTarget, type DispatchView } from "./session-dispatch.service";
import { cutText } from "../common/text-cut";

/** Long enough for a prompt to be pasted and confirmed; short of the web proxy's 30 s. */
const DEFAULT_WAIT_MS = 20_000;

export function targetOf(input: MuxSessionDto): DispatchTarget {
  const sessionKey = input.backend === "native" ? input.sessionId : input.tmuxId;
  if (!sessionKey) {
    throw new AppException("VALIDATION_FAILED", input.backend === "native" ? "sessionId is required" : "tmuxId is required", 400);
  }
  return { backend: input.backend, sessionKey };
}

export function webCaller(session: AuthSession): DispatchCaller {
  const name = typeof session.user.name === "string" && session.user.name.length > 0 ? session.user.name : String(session.user.email ?? session.user.id);
  return { id: session.user.id, name: cutText(name, 255).text, via: "web" };
}

/** A dispatch as this person reads it: the CLI's transcript path only at `operate` and above. */
export function viewFor(session: AuthSession, row: SessionDispatch): DispatchView {
  const view = toView(row);
  if (!view.activity || readsHostPaths(readerTierOf(session))) return view;
  return { ...view, activity: withoutTranscript(view.activity) };
}

/**
 * Automated input into sessions, for the dashboard and for scripts holding a session.
 *
 * Every request is queued and audited (target, length, code — never the text). A
 * request answers 200 with the outcome when it comes within `waitMs`, and 202 with
 * the dispatch otherwise; `GET /terminal/dispatches/:id` reads it later.
 */
export const automationHttpPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);
  const dispatches = pdmux.sessionDispatch;

  const submit = async (
    request: Request,
    set: { status?: number | string },
    session: AuthSession,
    hostId: string,
    action: DispatchAction,
    input: SessionTargetDto,
    body: DispatchRequest,
    extra: { personAnswer?: boolean } = {},
  ): Promise<{ dispatch: DispatchView }> => {
    const organizationId = resolveScopeId(session);
    const target = targetOf(input);
    const row = await audit(pdmux, request, session, `session.dispatch.${action}`,
      () => dispatches.submit({ organizationId, hostId, target, action, request: body, caller: webCaller(session), leaseId: input.leaseId ?? null, ...extra }),
      (created) => ({
        type: "host",
        id: hostId,
        metadata: {
          dispatchId: created.id,
          backend: target.backend,
          sessionKey: target.sessionKey,
          textBytes: created.textBytes,
          program: body.program,
          model: body.model,
          effort: body.effort,
          permissionMode: body.permissionMode,
        },
      }));
    const settled = await dispatches.waitFor(organizationId, row.id, input.waitMs ?? DEFAULT_WAIT_MS);
    if (!isFinal(settled.status)) set.status = 202;
    return { dispatch: viewFor(session, settled) };
  };

  return new Elysia({ name: "pdmux.automation.http" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .post("/terminal/:hostId/sessions/automation", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionAutomationDto, body);
      const target = targetOf(input);
      return audit(pdmux, request, session, input.enabled ? "session.automation.enable" : "session.automation.disable",
        () => dispatches.setEnabled(resolveScopeId(session), params.hostId, target, input.enabled, webCaller(session)),
        () => ({ type: "host", id: params.hostId, metadata: { backend: target.backend, sessionKey: target.sessionKey } }));
    })
    .post("/terminal/:hostId/sessions/send", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionSendDto, body);
      return submit(request, set, session, params.hostId, "send", input, { text: input.text, submit: input.submit ?? true });
    })
    .post("/terminal/:hostId/sessions/keys", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      // Only a person answers through this request: a key or an MCP caller has its own tools.
      if (session.apiKey) throw new AppException("FORBIDDEN", "Only a person signed in through the browser can answer the CLI's question here", 403);
      const input = dto(SessionKeysDto, body);
      // ⚠ ONLY A PERSON SIGNED IN THROUGH THE BROWSER answers past a lease a run holds, and only the
      // question named by `askId`. A key is refused under a lease as before (`answerAskIdOf`).
      return submit(request, set, session, params.hostId, "keys", input, {
        keys: input.keys,
        text: input.text ?? "",
        submit: input.submit ?? false,
        ...(input.askId ? { askId: input.askId } : {}),
      }, { personAnswer: true });
    })
    .post("/terminal/:hostId/sessions/start", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionStartDto, body);
      // ⚠ A CLI THAT ASKS NOTHING IS AN ADMINISTRATOR'S CALL. It runs whatever the
      // prompt says without stopping, including what a prompt injected into it says.
      // `planBypass` gets there with one answer to the plan question.
      if (asksBeforeNothing(input.permissionMode)) assertCanManageFleet(session);
      return submit(request, set, session, params.hostId, "start", input, {
        program: input.program,
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        permissionMode: input.permissionMode ?? "default",
        ...(input.cwd ? { cwd: input.cwd } : {}),
      });
    })
    .post("/terminal/:hostId/sessions/screen", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionTargetDto, body);
      return submit(request, set, session, params.hostId, "screen", input, {});
    })
    .post("/terminal/:hostId/sessions/lease", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionLeaseDto, body);
      const target = targetOf(input);
      set.status = 201;
      return audit(pdmux, request, session, "session.lease.take",
        () => dispatches.lease(resolveScopeId(session), params.hostId, target, webCaller(session), (input.ttlSec ?? 1800) * 1000),
        (lease) => ({ type: "host", id: params.hostId, metadata: { leaseId: lease.leaseId, backend: target.backend, sessionKey: target.sessionKey } }));
    })
    .post("/terminal/leases/:leaseId/renew", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(LeaseRenewDto, body ?? {});
      return dispatches.renewLease(resolveScopeId(session), params.leaseId, (input.ttlSec ?? 1800) * 1000);
    })
    .delete("/terminal/leases/:leaseId", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      return audit(pdmux, request, session, "session.lease.release",
        () => dispatches.releaseLease(resolveScopeId(session), params.leaseId),
        () => ({ type: "lease", id: params.leaseId }));
    })
    .get("/terminal/dispatches/:dispatchId", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      const view = viewFor(session, await dispatches.get(resolveScopeId(session), params.dispatchId));
      return { dispatch: isReadKey(session) ? dispatchForReadKey(view) : view };
    });
};
