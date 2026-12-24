import { cutText, withoutPositions } from "@pdmux/core";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import { Elysia } from "elysia";

import { apiKeyOfSession } from "../auth/api-key-policy";
import type { AuthSession } from "../auth/auth.service";
import { API_KEY_SURFACE_REFUSED } from "../auth/key-surface";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { clientAddressOf } from "../core/client-address";
import type { AppPlugin } from "../core/services";
import { resolveScopeId } from "../fleet/session-scope";
import { assertContinueKeepsGate, assertRunEditKeepsGate, assertSaveKeepsGate, skipRefusal } from "../mcp/approval-doors";
import { approvalKeyNotAllowed, enableKeyNotAllowed, GATE_REFUSALS, keyMayApprove } from "../mcp/approval-right";
import { readerTierOf, readsHostPaths } from "../hosts/host-view";
import { approvalReaderOf } from "./approval-access";
import { approvalForReadKey, definitionForReadKey, definitionForSharedReader, isReadKey, runForReadKey, runForSharedReader, runsForReader, runsForSharedReader, workflowForReadKey, workflowForSharedReader } from "./run-redaction";
import { actorOf as shareActorOf, sharesFor } from "../shares/shares.http";
import { asMember, assertHomeReach, listApprovals, listWorkflows, ownWorkflowScope, reachRun, reachRunList, reachStep, reachWorkflow, sharedVia, type WorkflowReach } from "./team-access";
import { workflowAisRoutes } from "../ais/workflow-ais.http";
import { permissionAudit, type HeldPermission, type KeyPermissionsService } from "../key-permissions/key-permissions.service";
import { audit, fileSessionFor, hostAccess, sessionFor } from "../pdmux/pdmux.http";
import { PDMUX } from "../pdmux/pdmux.services";
import { liveStepView } from "./live-step";
import { conversationQuery, StepConversations } from "./step-conversation";
import { WorkflowIssueForgetDto, WorkflowDecisionDto, WorkflowDrainDto, WorkflowLeaseAcknowledgeDto, WorkflowNodeRunDto, WorkflowPatchDto, WorkflowRunCancelDto, WorkflowRunContinueDto, WorkflowRunDto, WorkflowRunEditDto, WorkflowRunReopenDto, WorkflowRunRevisionDto, WorkflowRunSkipDto, WorkflowSaveDto, WorkflowTraceDto } from "./dto/workflow.dto";
import type { RunStatusFilter } from "./open-runs";
import { assertTraceSize, subjectGiven, traceGivenOf } from "./trace-input";
import type { WorkflowRunStatus } from "./workflow.entity";
import { WORKFLOWS } from "./workflow.module-key";
import { runForReader, WEBHOOK_BODY_MAX, type RunDetail, type WorkflowActor } from "./workflows.service";

const RUN_STATUSES: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention", "succeeded", "failed", "cancelled", "handed-over"];

/** The personal API key a request came with, as the auth layer records it; null for a person signed in. */
function keyOf(session: AuthSession): { id: string; name: string | null } | null {
  return session.apiKey ? { id: session.apiKey.keyId, name: session.apiKey.name } : apiKeyOfSession(session);
}

export function actorOf(session: AuthSession): WorkflowActor {
  const name = typeof session.user.name === "string" && session.user.name.length > 0 ? session.user.name : String(session.user.email ?? session.user.id);
  const key = keyOf(session);
  // A personal API key is a program, whoever made it: it may not choose an answer that grants something.
  // ⚠ AND IT IS NAMED, as over MCP: the same key reaches both, and it never answers an approval of a
  // run it started, whichever way either request came (`WorkflowsService.decide`).
  const viaKey = key ? { viaKey: { id: key.id, name: cutText(key.name ?? key.id, 255), over: "api" as const } } : {};
  return { ...approvalReaderOf(session), name: cutText(name, 255), person: key === null, ...viaKey };
}

/** The actor of what a key does only with an extra permission: the service asks for it. A key named without its tier holds none. */
function askingActor(permissions: Pick<KeyPermissionsService, "require">, session: AuthSession): WorkflowActor {
  const key = keyOf(session);
  if (!key) return actorOf(session);
  const asking = { keyId: key.id, name: key.name, userId: session.user.id, tier: session.apiKey?.tier ?? null };
  return { ...actorOf(session), allowed: (permission, refusal) => permissions.require(asking, permission, refusal) };
}

const usedAudit = (used: HeldPermission | null): Record<string, unknown> => (used ? permissionAudit(used) : {});

/**
 * ⚠ A KEY ANSWERS AN APPROVAL ONLY WITH THE APPROVAL RIGHT, BY THE RULE MCP ASKS
 * (`approval-right.ts`): the same key reaches both doors. A person signed in is not asked. A key
 * the auth layer named without its scopes has none to show, so it is refused.
 */
async function assertKeyMayApprove(session: AuthSession, isServerAdmin: (userId: string) => Promise<boolean>): Promise<void> {
  if (keyOf(session) === null) return;
  if (!session.apiKey || !(await keyMayApprove(session.apiKey, isServerAdmin))) throw approvalKeyNotAllowed();
}

/**
 * ⚠ A KEY IS HELD HERE TO WHAT MCP HOLDS IT TO (`approval-doors.ts`). EVERY key is asked on a save and
 * on a run edit: the approval right answers an approval, it does not take one out. These routes let a
 * key with the right past once, so it edited the approval out of a run it had started and may not
 * answer. This is the other half: a key WITHOUT the right also turns no workflow on and continues no
 * run past an approval nobody granted in it. A person signed in is asked by the service alone, which holds whoever may not answer an
 * approval, person or key, to the same on a skip and a run edit (`WorkflowsService.pastApproval`), and on a continue of a run nobody let start.
 */
async function keyWithoutRight(session: AuthSession, isServerAdmin: (userId: string) => Promise<boolean>): Promise<boolean> {
  if (keyOf(session) === null) return false;
  return !session.apiKey || !(await keyMayApprove(session.apiKey, isServerAdmin));
}

/** The refusals of an answer that name the key, each left as an audit row as MCP leaves it. */
const KEY_ANSWER_REFUSALS: ReadonlySet<string> = new Set(["APPROVAL_KEY_NOT_ALLOWED", "APPROVAL_STARTED_BY_THIS_KEY"]);

/** A run, or an answer holding one, as this person reads it (`runForReader`). */
function shown<T extends RunDetail | { run: RunDetail }>(session: AuthSession, value: T, reach?: WorkflowReach): T {
  // Through a team share no folder, host or session of the owner's machines is shown: a host share keeps those to `operate`.
  return reach?.shared ? runForSharedReader(value) : runForReader(value, readsHostPaths(readerTierOf(session)));
}

/** A read-tier key gets no step's output (`runForReadKey`), so not what one prints either. */
function requireOutputAccess(session: AuthSession): void {
  if (isReadKey(session)) throw new AppException(API_KEY_SURFACE_REFUSED, "Reading a step's output needs an API key with the write tier.", 403, { reason: "tier" });
}

async function assertEnabled(enabled: () => Promise<boolean>): Promise<void> {
  if (!(await enabled())) throw new AppException("WORKFLOWS_DISABLED", "Workflows are turned off on this server", 403);
}

/** An import body: the exported document, and whether to save it turned on (default: off). */
function importOf(body: unknown): { document: unknown; enabled: boolean } {
  if (typeof body !== "object" || body === null || Array.isArray(body) || !("enabled" in body)) return { document: body, enabled: false };
  const { enabled, ...document } = body as Record<string, unknown>;
  if (typeof enabled !== "boolean") throw new AppException("VALIDATION_ERROR", "enabled must be true or false", 400);
  return { document, enabled };
}

/**
 * A definition as a read asked for it: whole, or with `positions=omit` without where its cards stand, for a
 * comparison with a file that names no position. ⚠ LAST, on what this reader may see (a share, a read-tier key).
 */
function positionsAsked(query: Record<string, unknown>): <T extends { nodes: readonly object[] }>(definition: T) => T {
  if (query.positions === undefined) return (definition) => definition;
  if (query.positions !== "omit") throw new AppException("VALIDATION_ERROR", "positions is omit, or left out", 400);
  return withoutPositions;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * A webhook body, read no further than the cap. The web proxy refuses more first;
 * this holds for a caller that reaches the API without it.
 */
async function boundedText(request: Request): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > WEBHOOK_BODY_MAX) {
    throw new AppException("PAYLOAD_TOO_LARGE", `A webhook body is at most ${WEBHOOK_BODY_MAX} bytes`, 413);
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > WEBHOOK_BODY_MAX) {
      await reader.cancel().catch(() => undefined);
      throw new AppException("PAYLOAD_TOO_LARGE", `A webhook body is at most ${WEBHOOK_BODY_MAX} bytes`, 413);
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Workflows: definitions and their versions, runs and their steps, approvals, and the
 * webhook a sender starts a run with.
 *
 * Every change and every start is audited (ids, counts, codes — never a prompt, an
 * input value or a webhook body). Starting anything needs `workflowsEnabled`; reading,
 * editing and cancelling do not, so turning workflows off never strands a run.
 */
export const workflowHttpPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);
  const { service, drain, enabled, isServerAdmin } = context.services.resolve(WORKFLOWS);
  const conversations = new StepConversations(pdmux.agentFiles);
  /** Runs `act`, which may go past an approval; a refusal for that leaves an audit row under `action`. */
  const heldToGate = async <T>(request: Request, session: AuthSession, action: string, target: { type: string; id?: string; metadata?: Record<string, unknown> }, act: () => Promise<T>): Promise<T> => {
    try {
      return await act();
    } catch (error) {
      if (error instanceof AppException && GATE_REFUSALS.has(error.code)) {
        await pdmux.audit.recordRequest(action, request, session, { ...target, metadata: { ...target.metadata, refused: error.code } });
      }
      throw error;
    }
  };

  return new Elysia({ name: "pdmux.workflows.http" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    // The level table's `home` routes: a team share never gets past here (`team-access.ts`).
    .onBeforeHandle(({ request, route, params }) => assertHomeReach(pdmux.access, service, () => sessionFor(pdmux, request), request.method, route, params as Record<string, string | undefined>))
    .use(workflowAisRoutes(pdmux, () => context.services.resolve(WORKFLOWS).ais))
    .get("/workflows", async ({ request, query }) => {
      const session = await sessionFor(pdmux, request);
      const workflows = await service.list(resolveScopeId(session), query.period);
      return { workflows: isReadKey(session) ? workflows.map(workflowForReadKey) : await listWorkflows(sharesFor(context, pdmux), service, session, workflows, query.period) };
    })
    .post("/workflows", async ({ request, body, set }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowSaveDto, body);
      // As over MCP: no key saves a grant, and one without the right saves the workflow turned off for a person to turn on.
      const held = await keyWithoutRight(session, isServerAdmin);
      if (keyOf(session) !== null) await heldToGate(request, session, "workflow.create", { type: "workflow" }, () => assertSaveKeepsGate(service, resolveScopeId(session), null, input.definition));
      set.status = 201;
      return audit(pdmux, request, session, "workflow.create",
        () => service.create(resolveScopeId(session), actorOf(session), input.definition, held ? { enabled: false } : {}),
        (created) => ({ type: "workflow", id: created.id, label: created.name, metadata: { version: created.currentVersion, nodes: created.definition.nodes.length } }));
    })
    .post("/workflows/import", async ({ request, body, set }) => {
      const session = await sessionFor(pdmux, request);
      set.status = 201;
      // The body is an exported document as it is; `parseWorkflow` checks all of it. The one
      // thing beside it is `enabled`, taken out first so the document stays an exported one.
      // ⚠ Absent means turned off: an import must not start firing a schedule it was never asked to.
      const { document, enabled: turnedOn } = importOf(body);
      if (keyOf(session) !== null) {
        await heldToGate(request, session, "workflow.import", { type: "workflow", metadata: { enabled: turnedOn } }, async () => {
          if (turnedOn && (await keyWithoutRight(session, isServerAdmin))) throw enableKeyNotAllowed();
          await assertSaveKeepsGate(service, resolveScopeId(session), null, document);
        });
      }
      return audit(pdmux, request, session, "workflow.import",
        () => service.create(resolveScopeId(session), actorOf(session), document, { enabled: turnedOn }),
        (created) => ({ type: "workflow", id: created.id, label: created.name, metadata: { version: created.currentVersion, nodes: created.definition.nodes.length } }));
    })
    .get("/workflows/runs", async ({ request, query }) => {
      const session = await sessionFor(pdmux, request);
      const status = stringOf(query.status);
      if (status !== undefined && status !== "open" && !RUN_STATUSES.includes(status as WorkflowRunStatus)) {
        throw new AppException("VALIDATION_ERROR", "Unknown run status", 400);
      }
      const limit = Number(stringOf(query.limit) ?? "50");
      const reach = await reachRunList(pdmux.access, session, stringOf(query.workflowId));
      // ⚠ ADDS `quietHidden` TO THE ENVELOPE; `runs` is what it was. Runs that only checked are left out unless `checkOnly=show`. `status=open` adds `total`.
      const page = runsForReader(await service.listRunsPage(reach.scope, {
        ...(stringOf(query.workflowId) ? { workflowId: stringOf(query.workflowId) } : {}),
        ...(stringOf(query.subject) ? { subject: stringOf(query.subject) } : {}),
        ...(stringOf(query.includeDry) === "true" ? { includeDry: true } : {}),
        ...(status ? { status: status as RunStatusFilter } : {}),
        limit: Number.isFinite(limit) ? limit : 50,
        showCheckOnly: stringOf(query.checkOnly) === "show",
      }), isReadKey(session));
      // Through a team share a queued run's reason is its code alone: the numbers are the owner's.
      return { ...(reach.shared ? runsForSharedReader(page, await service.unsaid(page.runs.map((run) => run.id))) : page) };
    })
    // The lock groups of the organization: names, states and times, which a read-tier key reads too.
    .get("/workflows/groups", async ({ request }) => {
      const session = await sessionFor(pdmux, request);
      return { groups: await service.lockGroups(resolveScopeId(session)) };
    })
    // ⚠ THE WHOLE SERVER'S, not this organization's: it holds everybody's runs back and counts them, so only a server administrator reads it.
    .get("/workflows/drain", async ({ request }) => {
      await pdmux.auth.requireAdmin(request);
      return { drain: await drain.view() };
    })
    .put("/workflows/drain", async ({ request, body }) => {
      const session = await pdmux.auth.requireAdmin(request);
      const { draining } = dto(WorkflowDrainDto, body);
      const result = await drain.turn(draining, actorOf(session).name, (counts) =>
        pdmux.audit.recordRequest(draining ? "workflow.drain.start" : "workflow.drain.end", request, session, { type: "app-settings", id: "workflow-drain", ...(counts ? { metadata: counts } : {}) }));
      return { drain: result.drain };
    })
    .get("/workflows/runs/:runId", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      const reach = await reachRun(pdmux.access, service, session, params.runId, "GET /workflows/runs/:runId");
      const run = shown(session, await service.getRun(reach.scope, params.runId, asMember(actorOf(session), reach)), reach);
      const read = isReadKey(session) ? runForReadKey(run) : run;
      // Through a share the page is told the team and the level that let the caller in, to offer only what that level opens.
      return { run: reach.shared ? { ...read, sharing: await sharesFor(context, pdmux).sharingFor(session, reach.shared) } : read };
    })
    // What a step's command has printed so far, while it runs. ⚠ TO WHOEVER READS THE STEP'S OUTPUT IN THE RUN ABOVE, AND
    // THROUGH THE SAME FILTER: not a read-tier key, and without a conversation's place for whoever is not given it there.
    .get("/workflows/runs/:runId/steps/:stepId/output", async ({ request, params, query }) => {
      const session = await sessionFor(pdmux, request);
      requireOutputAccess(session);
      const reach = await reachRun(pdmux.access, service, session, params.runId, "GET /workflows/runs/:runId/steps/:stepId/output");
      const step = await service.stepOfRun(reach.scope, params.runId, params.stepId);
      const withheld = reach.shared !== null || !readsHostPaths(readerTierOf(session));
      return { output: liveStepView(step, { live: pdmux.agentExec.live, registry: pdmux.agentRegistry }, { withheld, since: stringOf(query.since) }) };
    })
    // The conversation the step's AI had, read from the host's disk for this one answer. ⚠ THE DOOR IS THE FILE EXPLORER'S, for this
    // person and that host: that a run is shared opens its page, not a file of the machine it ran on.
    .get("/workflows/runs/:runId/steps/:stepId/conversation", async ({ request, params, query }) => {
      const session = await fileSessionFor(pdmux, request);
      const reach = await reachRun(pdmux.access, service, session, params.runId, "GET /workflows/runs/:runId/steps/:stepId/conversation");
      const { attempt, since, before } = conversationQuery(query);
      const step = await service.stepOfRun(reach.scope, params.runId, params.stepId);
      if (step.hostId === null) throw new AppException("CONVERSATION_NONE", "This step does not say where a conversation is kept", 404);
      const { homeScope } = await hostAccess(pdmux, session, step.hostId, "GET /hosts/:hostId/files/content");
      const conversation = await conversations.read({ reader: session.user.id, step, attempt, host: { scope: homeScope, id: step.hostId }, since, before },
        // Who, which run, which step and where an earlier part ends: never a word of it, nor where it is kept.
        () => pdmux.audit.recordRequest("workflow.run.conversation", request, session, { type: "workflow-run", id: params.runId, metadata: { stepId: step.id, ...(before === null ? {} : { before }) } }));
      return { conversation };
    })
    .post("/workflows/runs/:runId/cancel", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowRunCancelDto, body ?? {});
      const reach = await reachRun(pdmux.access, service, session, params.runId, "POST /workflows/runs/:runId/cancel");
      return audit(pdmux, request, session, "workflow.run.cancel",
        async () => ({ run: await service.cancelRun(reach.scope, params.runId, asMember(actorOf(session), reach), input.revision, input.interrupt) }),
        (result) => ({ type: "workflow", id: result.run.workflowId, metadata: { runId: params.runId, ...sharedVia(reach) } }));
    })
    // A person changing a run as it runs. Each names the revision it saw and is audited
    // with ids and setting names only: a step's settings can hold a prompt.
    .post("/workflows/runs/:runId/edits", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowRunEditDto, body);
      return audit(pdmux, request, session, `workflow.run.${input.action}`,
        () => heldToGate(request, session, `workflow.run.${input.action}`, { type: "workflow-run", id: params.runId, metadata: { action: input.action, nodeId: input.nodeId } }, async () => {
          if (keyOf(session) !== null) await assertRunEditKeepsGate(service, resolveScopeId(session), params.runId, input);
          return shown(session, await service.editRun(resolveScopeId(session), params.runId, actorOf(session), input));
        }),
        (result) => ({
          type: "workflow-run",
          id: params.runId,
          metadata: { workflowId: result.run.workflowId, nodeId: input.nodeId, ...(input.action === "insert" ? { newNodeId: result.nodeId, position: input.position } : {}), fields: result.fields, revision: result.run.revision },
        }));
    })
    .post("/workflows/runs/:runId/pause", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowRunRevisionDto, body);
      return audit(pdmux, request, session, "workflow.run.pause",
        async () => ({ run: shown(session, await service.pauseRun(resolveScopeId(session), params.runId, actorOf(session), input.revision)) }),
        (result) => ({ type: "workflow-run", id: params.runId, metadata: { workflowId: result.run.workflowId, revision: result.run.revision } }));
    })
    .post("/workflows/runs/:runId/resume", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowRunRevisionDto, body);
      return audit(pdmux, request, session, "workflow.run.resume",
        async () => ({ run: shown(session, await service.resumeRun(resolveScopeId(session), params.runId, actorOf(session), input.revision)) }),
        (result) => ({ type: "workflow-run", id: params.runId, metadata: { workflowId: result.run.workflowId, revision: result.run.revision } }));
    })
    // A person, or a key with `runs:override`, starts a run that waits for its lock group now.
    .post("/workflows/runs/:runId/start-now", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      await assertEnabled(enabled);
      const input = dto(WorkflowRunRevisionDto, body);
      let used: HeldPermission | null = null;
      return audit(pdmux, request, session, "workflow.run.group-skip",
        async () => {
          const started = await service.startNow(resolveScopeId(session), params.runId, askingActor(pdmux.keyPermissions, session), input.revision);
          used = started.used;
          return { run: shown(session, started.run), ahead: started.ahead };
        },
        (result) => ({ type: "workflow-run", id: params.runId, metadata: { workflowId: result.run.workflowId, group: result.run.group?.name ?? null, aheadRunIds: result.ahead, revision: result.run.revision, ...usedAudit(used) } }));
    })
    // A person, or a key with `runs:override`, lets a run type again into a session somebody typed into. Like a resume it needs no switch.
    .post("/workflows/runs/:runId/leases/:leaseId/acknowledge", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowLeaseAcknowledgeDto, body);
      const { run, acknowledged, used } = await service.acknowledgeLease(resolveScopeId(session), params.runId, params.leaseId, askingActor(pdmux.keyPermissions, session), new Date(input.seen));
      // Nothing stood, or somebody else let it go on first: nobody did anything here.
      if (acknowledged) {
        const { nodeId, hostId, backend, sessionKey, intervenedAt, intervenedBy } = acknowledged;
        await pdmux.audit.recordRequest("workflow.lease.acknowledge", request, session, {
          type: "workflow-run", id: params.runId,
          metadata: { workflowId: run.workflowId, nodeId, hostId, backend, sessionKey, intervenedAt, source: intervenedBy?.source ?? null, tag: intervenedBy?.tag ?? null, ...usedAudit(used) },
        });
      }
      return { run: shown(session, run) };
    })
    // A new run that continues an ended one from a step. Starting a run needs workflows on,
    // and a key is held to a turned-off workflow as on the start route below.
    .post("/workflows/runs/:runId/continue", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      await assertEnabled(enabled);
      const input = dto(WorkflowRunContinueDto, body);
      const allowDisabled = apiKeyOfSession(session) === null;
      set.status = 202;
      return audit(pdmux, request, session, "workflow.run.continue",
        () => heldToGate(request, session, "workflow.run.continue", { type: "workflow-run", id: params.runId, metadata: { nodeId: input.nodeId } }, async () => {
          if (await keyWithoutRight(session, isServerAdmin)) await assertContinueKeepsGate(service, resolveScopeId(session), params.runId, input.nodeId);
          return { run: await service.continueRun(resolveScopeId(session), params.runId, actorOf(session), input, { allowDisabled }) };
        }),
        (result) => ({ type: "workflow-run", id: result.run.id, metadata: { workflowId: result.run.workflowId, fromRunId: params.runId, nodeId: input.nodeId, confirmed: input.confirm === true } }));
    })
    // A person stops a clean-up that is running. Like a cancel, it needs no switch: stopping
    // is always allowed.
    .post("/workflows/runs/:runId/cleanup/stop", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      return audit(pdmux, request, session, "workflow.run.cleanup.stop",
        async () => ({ run: shown(session, await service.stopCleanup(resolveScopeId(session), params.runId, actorOf(session))) }),
        (result) => ({ type: "workflow-run", id: params.runId, metadata: { workflowId: result.run.workflowId } }));
    })
    .post("/workflows/runs/:runId/steps/:stepId/retry", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowRunReopenDto, body);
      return audit(pdmux, request, session, "workflow.run.retry",
        async () => shown(session, await service.retryStep(resolveScopeId(session), params.runId, params.stepId, actorOf(session), input.revision, input.typed)),
        (result) => ({ type: "workflow-run", id: params.runId, metadata: { workflowId: result.run.workflowId, stepId: params.stepId, nodeId: result.nodeId, outcome: result.outcome, revision: result.run.revision } }));
    })
    .post("/workflows/runs/:runId/steps/:stepId/skip", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowRunSkipDto, body);
      return audit(pdmux, request, session, "workflow.run.skip",
        () => heldToGate(request, session, "workflow.run.skip", { type: "workflow-run", id: params.runId, metadata: { stepId: params.stepId } }, async () => {
          // ⚠ As over MCP: skipping an approval, the group it is in, or a step by a branch around one, decides it (`skipRefusal`).
          const refused = keyOf(session) === null ? null : await skipRefusal(service, resolveScopeId(session), params.runId, { stepId: params.stepId, revision: input.revision, branch: input.branch }, async () => !(await keyWithoutRight(session, isServerAdmin)));
          if (refused) throw refused;
          return shown(session, await service.skipStep(resolveScopeId(session), params.runId, params.stepId, actorOf(session), input.revision, input.typed, input.branch));
        }),
        (result) => ({ type: "workflow-run", id: params.runId, metadata: { workflowId: result.run.workflowId, stepId: params.stepId, nodeId: result.nodeId, revision: result.run.revision, ...(input.branch !== undefined ? { branch: input.branch } : {}) } }));
    })
    .get("/workflows/approvals", async ({ request }) => {
      const session = await sessionFor(pdmux, request);
      const approvals = await service.pendingApprovals(resolveScopeId(session), actorOf(session));
      return { approvals: isReadKey(session) ? approvals.map(approvalForReadKey) : await listApprovals(sharesFor(context, pdmux), service, session, actorOf(session), approvals) };
    })
    .post("/workflows/approvals/:stepId", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowDecisionDto, body);
      let reach: WorkflowReach | null = null;
      return audit(pdmux, request, session, "workflow.approval.decide",
        async () => {
          try {
            // Asked first, as MCP asks it: a key that may not approve hears so whatever the step is.
            await assertKeyMayApprove(session, isServerAdmin);
            reach = await reachStep(pdmux.access, service, session, params.stepId);
            return await service.decide(reach.scope, params.stepId, asMember(actorOf(session), reach), input.option);
          } catch (error) {
            // As over MCP: a key refused an answer (not allowed, or the run is its own) leaves a row.
            if (error instanceof AppException && KEY_ANSWER_REFUSALS.has(error.code)) {
              await pdmux.audit.recordRequest("workflow.approval.decide", request, session, { type: "workflow-step", id: params.stepId, metadata: { option: input.option, refused: error.code } });
            }
            throw error;
          }
        },
        (result) => ({ type: "workflow-run", id: result.runId, metadata: { stepId: result.stepId, option: result.option, ...(result.namedApprover ? { namedApprover: true } : {}), ...(reach ? sharedVia(reach) : {}) } }));
    })
    .post("/workflows/hooks/:token", async ({ request, params, set }) => {
      const text = await boundedText(request);
      const { workflow, run, duplicate } = await service.receiveWebhook(params.token, request.headers, text, enabled);
      if (!duplicate) {
        await pdmux.audit.record({
          action: "workflow.webhook.receive",
          targetType: "workflow",
          targetId: workflow.id,
          targetLabel: workflow.name,
          ip: clientAddressOf(request.headers) ?? null,
          metadata: { runId: run.id, status: run.status, bodyBytes: Buffer.byteLength(text, "utf8"), delivery: run.deliveryId !== null },
        });
      }
      // Accepted, not done: the run starts from the queue, after its approval if it needs one.
      set.status = 202;
      return { runId: run.id, status: run.status, duplicate };
    }, { parse: "none" })
    .get("/workflows/:workflowId", async ({ request, params, query }) => {
      const session = await sessionFor(pdmux, request);
      const asked = positionsAsked(query);
      const reach = await reachWorkflow(pdmux.access, session, params.workflowId, "GET /workflows/:workflowId");
      const found = await service.get(reach.scope, params.workflowId);
      // Through a share: the definition without the owner's places and people, and the team and level that let the caller in.
      const workflow = reach.shared ? { ...workflowForSharedReader(found, await service.unsaid(found.paused ? [found.paused.runId] : [])), sharing: await sharesFor(context, pdmux).sharingFor(session, reach.shared) } : found;
      const shown = isReadKey(session) ? workflowForReadKey(workflow) : workflow;
      return { workflow: { ...shown, definition: asked(shown.definition) } };
    })
    .put("/workflows/:workflowId", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowSaveDto, body);
      if (keyOf(session) !== null) {
        await heldToGate(request, session, "workflow.update", { type: "workflow", id: params.workflowId }, () => assertSaveKeepsGate(service, resolveScopeId(session), params.workflowId, input.definition));
      }
      return audit(pdmux, request, session, "workflow.update",
        async () => service.update(await ownWorkflowScope(pdmux.access, session, params.workflowId), params.workflowId, actorOf(session), input.definition),
        (updated) => ({ type: "workflow", id: updated.id, label: updated.name, metadata: { version: updated.currentVersion, nodes: updated.definition.nodes.length } }));
    })
    .patch("/workflows/:workflowId", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(WorkflowPatchDto, body);
      if (input.enabled && (await keyWithoutRight(session, isServerAdmin))) {
        await heldToGate(request, session, "workflow.enable", { type: "workflow", id: params.workflowId, metadata: { enabled: true } }, async () => {
          throw enableKeyNotAllowed();
        });
      }
      return audit(pdmux, request, session, input.enabled ? "workflow.enable" : "workflow.disable",
        async () => service.setEnabled(await ownWorkflowScope(pdmux.access, session, params.workflowId), params.workflowId, actorOf(session), input.enabled),
        (updated) => ({ type: "workflow", id: updated.id, label: updated.name }));
    })
    .delete("/workflows/:workflowId", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      const scope = await ownWorkflowScope(pdmux.access, session, params.workflowId);
      const shares = sharesFor(context, pdmux);
      // Read only for a workflow in that scope: the shares of one this request cannot delete are not its to read.
      const ending = (await service.placeOfWorkflow(params.workflowId)) === scope ? await shares.ofWorkflow(params.workflowId) : [];
      return audit(pdmux, request, session, "workflow.delete",
        async () => {
          const removed = await service.remove(scope, params.workflowId, actorOf(session));
          // PostgreSQL's foreign key has removed the shares with it; SQLite has none, so they are ended here, and logged.
          await shares.end(ending, "resource-deleted", shareActorOf(session));
          return removed;
        },
        (removed) => ({ type: "workflow", id: removed.id, label: removed.name }));
    })
    .get("/workflows/:workflowId/issues", async ({ request, params, query }) => {
      const session = await sessionFor(pdmux, request);
      const reach = await reachWorkflow(pdmux.access, session, params.workflowId, "GET /workflows/:workflowId/issues");
      return service.issues(reach.scope, params.workflowId, query, isReadKey(session));
    })
    .get("/workflows/:workflowId/issues/moves", async ({ request, params, query }) => {
      const session = await sessionFor(pdmux, request);
      const reach = await reachWorkflow(pdmux.access, session, params.workflowId, "GET /workflows/:workflowId/issues/moves");
      return service.issueMoves(reach.scope, params.workflowId, query.subject, reach.shared !== null || isReadKey(session));
    })
    .post("/workflows/:workflowId/issues/forget", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      if (isReadKey(session)) throw new AppException(API_KEY_SURFACE_REFUSED, "Forgetting issue values requires a write key", 403);
      const input = dto(WorkflowIssueForgetDto, body);
      const scope = await ownWorkflowScope(pdmux.access, session, params.workflowId);
      const { issue } = await audit(pdmux, request, session, "workflow.issue.forgotten",
        () => service.forgetIssue(scope, params.workflowId, actorOf(session), input),
        ({ names }) => ({ type: "workflow", id: params.workflowId, metadata: { subject: input.subject, names } }));
      return { issue };
    })
    .get("/workflows/:workflowId/versions", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      const reach = await reachWorkflow(pdmux.access, session, params.workflowId, "GET /workflows/:workflowId/versions");
      return { versions: await service.versions(reach.scope, params.workflowId) };
    })
    .get("/workflows/:workflowId/versions/:version", async ({ request, params, query }) => {
      const session = await sessionFor(pdmux, request);
      const asked = positionsAsked(query);
      const version = Number(params.version);
      if (!Number.isInteger(version) || version < 1) throw new AppException("VALIDATION_ERROR", "A version is a positive whole number", 400);
      const reach = await reachWorkflow(pdmux.access, session, params.workflowId, "GET /workflows/:workflowId/versions/:version");
      const definition = await service.definition(reach.scope, params.workflowId, version);
      const shown = reach.shared ? definitionForSharedReader(definition) : definition;
      return { definition: asked(isReadKey(session) ? definitionForReadKey(shown) : shown) };
    })
    .get("/workflows/:workflowId/export", async ({ request, params, query, set }) => {
      const session = await sessionFor(pdmux, request);
      const asked = positionsAsked(query);
      const definition = await service.definition(await ownWorkflowScope(pdmux.access, session, params.workflowId), params.workflowId);
      set.headers["content-disposition"] = `attachment; filename="workflow-${params.workflowId}.json"`;
      // The document as saved: importing it gives the same workflow. Not to a read-tier key (`definitionForReadKey`).
      return asked(isReadKey(session) ? definitionForReadKey(definition) : definition);
    })
    .post("/workflows/:workflowId/webhook", async ({ request, params }) => {
      const session = await sessionFor(pdmux, request);
      // ⚠ THE TOKEN AND THE SECRET ARE NOT AUDITED: they are shown once, here, and nowhere else.
      return audit(pdmux, request, session, "workflow.webhook.rotate",
        () => service.rotateWebhook(resolveScopeId(session), params.workflowId, actorOf(session)),
        (credentials) => ({ type: "workflow", id: params.workflowId, metadata: { signed: credentials.secret !== null } }));
    })
    .post("/workflows/:workflowId/trace", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      assertTraceSize(request, body);
      const input = dto(WorkflowTraceDto, body);
      // ⚠ NOT AUDITED, NOT STORED, NOT LOGGED. A trace reads and answers; the text it fills in is a prompt's or a command's.
      return { trace: await service.trace(resolveScopeId(session), params.workflowId, {
        ...(input.version !== undefined ? { version: input.version } : {}),
        ...(input.definition !== undefined ? { definition: input.definition } : {}),
        ...(input.fromRunId !== undefined ? { fromRunId: input.fromRunId } : {}),
        ...(input.inputs !== undefined ? { inputs: input.inputs } : {}),
        ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
        ...(input.maxVisits !== undefined ? { maxVisits: input.maxVisits } : {}),
        ...(input.evaluatePatterns !== undefined ? { evaluatePatterns: input.evaluatePatterns } : {}),
        ...(input.subjectState !== undefined ? { subjectState: input.subjectState } : {}),
        ...subjectGiven(input.subject, input.subjectUrl),
        given: traceGivenOf(input.outputs),
      }, { hostPaths: readsHostPaths(readerTierOf(session)), readKey: isReadKey(session) }) };
    })
    .post("/workflows/:workflowId/node-runs", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      await assertEnabled(enabled);
      assertTraceSize(request, body, "A request to run one node");
      const { outputs, subject, subjectUrl, ...input } = dto(WorkflowNodeRunDto, body);
      set.status = 202;
      // ⚠ WHICH NODE AND WHETHER IT WAS A DRAFT, NEVER A VALUE: the prompt and the values put in are an issue's text.
      let used: HeldPermission | null = null;
      return audit(pdmux, request, session, "workflow.node-run",
        async () => {
          const started = await service.runNode(resolveScopeId(session), params.workflowId, askingActor(pdmux.keyPermissions, session), {
            ...input, given: traceGivenOf(outputs), ...subjectGiven(subject, subjectUrl),
          }, { hostPaths: readsHostPaths(readerTierOf(session)), readKey: isReadKey(session) });
          used = started.used;
          return { run: started.run, ...(started.triggerWithheld ? { triggerWithheld: true } : {}) };
        },
        (result) => ({ type: "workflow", id: params.workflowId, metadata: { runId: result.run.id, nodeId: input.nodeId, draft: input.definition !== undefined, ...(input.fromRunId ? { fromRunId: input.fromRunId } : {}), ...usedAudit(used) } }));
    })
    .post("/workflows/:workflowId/runs", async ({ request, params, body, set }) => {
      const session = await sessionFor(pdmux, request);
      await assertEnabled(enabled);
      const input = dto(WorkflowRunDto, body ?? {});
      set.status = 202;
      // ⚠ ONLY A PERSON SIGNED IN TRIES A TURNED-OFF WORKFLOW. A personal API key reaches
      // this route too, and a key is held to what its MCP twin is: a workflow that is off
      // stays off (`WORKFLOW_DISABLED`) until a person turns it on.
      const reach = await reachWorkflow(pdmux.access, session, params.workflowId, "POST /workflows/:workflowId/runs");
      const allowDisabled = apiKeyOfSession(session) === null;
      const dryRun = input.dryRun === true;
      const dryRunFiles = input.dryRunFiles === true;
      // Input keys are recorded, their values are not: an input can be a prompt.
      return audit(pdmux, request, session, "workflow.run.request",
        async () => ({ run: await service.runManual(reach.scope, params.workflowId, asMember(actorOf(session), reach), input.inputs ?? {}, { allowDisabled, dryRun, dryRunFiles, subject: input.subject ? { key: input.subject, url: input.subjectUrl ?? null } : null }) }),
        (result) => ({ type: "workflow", id: params.workflowId, metadata: { runId: result.run.id, inputKeys: Object.keys(input.inputs ?? {}).slice(0, 32), ...(dryRun ? { dryRun } : {}), ...(dryRunFiles ? { dryRunFiles } : {}), ...(reach.shared ? { ...sharedVia(reach), ownerId: result.run.ownerId, startedById: session.user.id } : {}) } }));
    });
};
