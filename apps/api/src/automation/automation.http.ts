import { asksBeforeNothing, startAsksNothing } from "@pdmux/core";
import type { AccessDecision, NeededLevel } from "../fleet/access";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import { Elysia } from "elysia";

import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import type { AppPlugin } from "../core/services";
import { assertCanManageFleet, resolveScopeId } from "../fleet/session-scope";
import { readerTierOf, readsHostPaths, withoutTranscript } from "../hosts/host-view";
import { refusesAccess } from "../terminal/terminal-access";
import { asPersonal, audit, ownPersonalBesides, sessionFor } from "../pdmux/pdmux.http";
import { PDMUX } from "../pdmux/pdmux.services";
import { isReadKey } from "../workflows/run-redaction";
import { KEPT_AS_CHOICE } from "./carried-choices";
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
import { assertSwitchChange, type SwitchCaller } from "./session-switches";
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

/** Whose hand changes a switch: the person signed in, or the key the request came with. */
function switchCaller(session: AuthSession): SwitchCaller {
  const { id, name } = webCaller(session);
  if (!session.apiKey) return { id, name, by: "person" };
  return { id, name, by: session.apiKey.tier === "admin" ? "admin-key" : "key" };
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
    need: NeededLevel,
    extra: { personAnswer?: boolean } = {},
  ): Promise<{ dispatch: DispatchView }> => {
    const target = targetOf(input);
    // The host's own scope, also through a team share: the dispatch is that scope's record.
    // Starting a CLI opens something new on the host, which only a share of the whole host reaches.
    const decision = await decisionFor(session, hostId, target, need, action === "start");
    const organizationId = decision.homeScope;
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
    const view = viewFor(session, settled);
    // Through a view share the person reads the screen, not the host's paths: as `readDispatch` answers later.
    return { dispatch: decision.via === "team" && decision.level === "view" && view.activity ? { ...view, activity: withoutTranscript(view.activity) } : view };
  };

  /**
   * The scope a session route acts in (`fleet/access.ts`): the caller's own, or the host owner's through a
   * team share of the host or of this one native session (`hostWide`: of the host only). Refused as a host
   * that does not exist otherwise.
   */
  const decisionFor = (session: AuthSession, hostId: string, target: { backend: string; sessionKey: string }, need: NeededLevel, hostWide = false): Promise<AccessDecision> =>
    pdmux.access.session(session, hostId, !hostWide && target.backend === "native" ? target.sessionKey : "", need);
  const scopeFor = async (session: AuthSession, hostId: string, target: { backend: string; sessionKey: string }, need: NeededLevel, hostWide = false): Promise<string> =>
    (await decisionFor(session, hostId, target, need, hostWide)).homeScope;

  /**
   * ⚠ A CLI THAT ASKS NOTHING IS AN ADMINISTRATOR'S CALL, MADE WHERE THE HOST LIVES. It runs whatever the prompt
   * says without stopping, including what a prompt injected into it says; `planBypass` gets there with one
   * answer to the plan question. The guard (`assertCanManageFleet`) is judged in the host's own scope:
   * - the scope the caller acts in: the guard as it is (an organization's administrators, a key's admin tier);
   * - their own personal host while an organization is active (team sharing on, a person on the web): the
   *   personal scope's rule, as if no organization were active. The organization decides nothing about it;
   * - through a share of any level: never. `start` then asks for `home`, which no share reaches: 403
   *   SHARE_LEVEL_TOO_LOW for a share of the whole host, the host's 404 for anything less.
   * Otherwise the guard's refusal, as before, so a host the caller does not reach answers what it always did.
   */
  const assertMayStartAskingNothing = async (session: AuthSession, hostId: string): Promise<void> => {
    try {
      assertCanManageFleet(session);
    } catch (refused) {
      let decided: AccessDecision;
      try {
        decided = await pdmux.access.session(session, hostId, "", "home");
      } catch (error) {
        if (error instanceof AppException && error.code === "SHARE_LEVEL_TOO_LOW") throw error;
        if (refusesAccess(error)) throw refused;
        throw error;
      }
      if (!ownPersonalBesides(session, decided)) throw refused;
      assertCanManageFleet(asPersonal(session));
    }
  };

  /**
   * A dispatch or lease the caller took through a team share, read where it was filed: the host owner's
   * scope, while the caller's share still reaches its session at `need`. Null for anything else, and the
   * caller's own scope answers as before: a record of somebody else's stays a record that does not exist.
   */
  const sharedRecord = async (
    session: AuthSession,
    record: { organizationId: string; hostId: string; target: DispatchTarget; takenBy: string | null },
    need: NeededLevel,
    hostWide: boolean,
  ): Promise<AccessDecision | null> => {
    if (record.takenBy === null || record.takenBy !== session.user.id || record.organizationId === resolveScopeId(session)) return null;
    try {
      const sessionKey = !hostWide && record.target.backend === "native" ? record.target.sessionKey : "";
      const decision = await pdmux.access.session(session, record.hostId, sessionKey, need);
      return decision.via === "team" && decision.homeScope === record.organizationId ? decision : null;
    } catch (error) {
      if (refusesAccess(error)) return null;
      throw error;
    }
  };

  /** The scope a lease is renewed or released in: the caller's own, or the host's for one they took through a share. */
  const leaseScope = async (session: AuthSession, leaseId: string): Promise<string> => {
    const lease = await dispatches.leaseOf(leaseId);
    const shared = lease ? await sharedRecord(session, { ...lease, takenBy: lease.ownerId }, "operate", false) : null;
    return shared?.homeScope ?? resolveScopeId(session);
  };

  /** A dispatch the caller may read: one of their own scope, or one they sent through a share that still holds. */
  const readDispatch = async (session: AuthSession, dispatchId: string): Promise<DispatchView> => {
    let row: SessionDispatch;
    let shared: AccessDecision | null = null;
    try {
      row = await dispatches.get(resolveScopeId(session), dispatchId);
    } catch (error) {
      if (!(error instanceof AppException) || error.code !== "DISPATCH_NOT_FOUND") throw error;
      const found = await dispatches.find(dispatchId);
      shared = found
        ? await sharedRecord(session, { organizationId: found.organizationId, hostId: found.hostId, target: { backend: found.backend, sessionKey: found.sessionKey }, takenBy: found.requestedById }, found.action === "screen" ? "view" : "operate", found.action === "start")
        : null;
      if (!found || !shared) throw error;
      row = found;
    }
    const view = viewFor(session, row);
    // Through a view share the person reads the screen, not the host's paths.
    return shared?.level === "view" && view.activity ? { ...view, activity: withoutTranscript(view.activity) } : view;
  };

  return new Elysia({ name: "pdmux.automation.http" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .post("/terminal/:hostId/sessions/automation", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionAutomationDto, body);
      const target = targetOf(input);
      const { enabled, wakeOnNotes } = input;
      assertSwitchChange({ enabled, wakeOnNotes });
      const organizationId = await scopeFor(session, params.hostId, target, "home");
      const about = () => ({ type: "host", id: params.hostId, metadata: { backend: target.backend, sessionKey: target.sessionKey, ...KEPT_AS_CHOICE } });
      if (enabled !== undefined) {
        await audit(pdmux, request, session, enabled ? "session.automation.enable" : "session.automation.disable",
          () => dispatches.setEnabled(organizationId, params.hostId, target, enabled, switchCaller(session)), about);
      }
      if (wakeOnNotes !== undefined) {
        await audit(pdmux, request, session, wakeOnNotes ? "note.wake.enable" : "note.wake.disable",
          () => dispatches.setWakeOnNotes(organizationId, params.hostId, target, wakeOnNotes, switchCaller(session)).then(() => ({})), about);
      }
      return dispatches.switches(organizationId, params.hostId, target);
    })
    .post("/terminal/:hostId/sessions/send", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionSendDto, body);
      return submit(request, set, session, params.hostId, "send", input, { text: input.text, submit: input.submit ?? true }, "operate");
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
      }, "operate", { personAnswer: true });
    })
    .post("/terminal/:hostId/sessions/start", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionStartDto, body);
      // By the mode it names, or by what the program's definition adds: the definition is the one of the scope the host lives in.
      const asksNothing = asksBeforeNothing(input.permissionMode)
        || startAsksNothing(input, await pdmux.aiPrograms.catalog((await decisionFor(session, params.hostId, targetOf(input), "operate", true)).homeScope));
      // ⚠ A CLI THAT ASKS NOTHING: the host's own administrators only, never a share (`assertMayStartAskingNothing`).
      if (asksNothing) await assertMayStartAskingNothing(session, params.hostId);
      return submit(request, set, session, params.hostId, "start", input, {
        program: input.program,
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        permissionMode: input.permissionMode ?? "default",
        ...(input.cwd ? { cwd: input.cwd } : {}),
      }, asksNothing ? "home" : "operate");
    })
    .post("/terminal/:hostId/sessions/screen", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionTargetDto, body);
      return submit(request, set, session, params.hostId, "screen", input, {}, "view");
    })
    .post("/terminal/:hostId/sessions/lease", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(SessionLeaseDto, body);
      const target = targetOf(input);
      set.status = 201;
      return audit(pdmux, request, session, "session.lease.take",
        async () => dispatches.lease(await scopeFor(session, params.hostId, target, "operate"), params.hostId, target, webCaller(session), (input.ttlSec ?? 1800) * 1000),
        (lease) => ({ type: "host", id: params.hostId, metadata: { leaseId: lease.leaseId, backend: target.backend, sessionKey: target.sessionKey } }));
    })
    .post("/terminal/leases/:leaseId/renew", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(LeaseRenewDto, body ?? {});
      return dispatches.renewLease(await leaseScope(session, params.leaseId), params.leaseId, (input.ttlSec ?? 1800) * 1000);
    })
    .delete("/terminal/leases/:leaseId", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      return audit(pdmux, request, session, "session.lease.release",
        async () => dispatches.releaseLease(await leaseScope(session, params.leaseId), params.leaseId),
        () => ({ type: "lease", id: params.leaseId }));
    })
    .get("/terminal/dispatches/:dispatchId", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      const view = await readDispatch(session, params.dispatchId);
      return { dispatch: isReadKey(session) ? dispatchForReadKey(view) : view };
    });
};
