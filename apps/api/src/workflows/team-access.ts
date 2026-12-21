import type { ListSharing, ShareLevel } from "@pdmux/protocol/shares";

import { reachesTeamShares } from "../auth/session-client";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { workflowNotFound, type AccessDecision, type AccessService, type NeededLevel } from "../fleet/access";
import { ROUTE_LEVELS } from "../fleet/access-levels";
import { resolveScopeId } from "../fleet/session-scope";
import type { SharesService } from "../shares/shares.service";
import { workflowForSharedReader } from "./run-redaction";
import type { WorkflowActor, WorkflowsService, WorkflowSummary } from "./workflows.service";

/**
 * Where a workflow route acts: the caller's own scope, as it always has, or a workflow owner's scope
 * through a team share (`fleet/access.ts`). Runs and approval steps are decided through their workflow.
 *
 * ⚠ A SHARED RUN IS THE OWNER'S RUN. It is filed in the owner's scope and acts with the owner's
 * authority (`ownerId`); the member is only who started it (`startedById`). So a member never gets
 * more than the level says: they start a run, cancel a run they started, and read; changing the
 * workflow or a run stays with its scope, and approving stays with the owner and the people an
 * approval names (`WorkflowsService.answerRight`), never with whoever started the run.
 *
 * ⚠ ONLY A PERSON SIGNED IN. `AccessService` refuses a session that carries its key; a session the
 * auth layer names a key for is refused here as well. Either hears the 404 of no such workflow.
 */
export interface WorkflowReach {
  /** The scope the service reads and writes in. */
  scope: string;
  /** The team share that let the caller in; null in the caller's own scope. */
  shared: { teamId: string; level: ShareLevel; homeScope: string } | null;
  /** Reached an approval step of a personal workflow only because the step names the caller as an approver. */
  named?: true;
}

/** The part of the services a reach is decided with. */
export type ReachServices = Pick<WorkflowsService, "placeOfRun" | "placeOfStep" | "approverNow">;

function needOf(route: string): NeededLevel {
  const entry = ROUTE_LEVELS[route];
  if (!entry) throw new Error(`No access level for ${route}`);
  return entry.need;
}

function own(session: AuthSession): WorkflowReach {
  return { scope: resolveScopeId(session), shared: null };
}

function reachOf(decision: AccessDecision, session: AuthSession): WorkflowReach {
  if (decision.via === "own") return { scope: decision.homeScope, shared: null };
  if (!reachesTeamShares(session)) throw workflowNotFound();
  return { scope: decision.homeScope, shared: { teamId: decision.teamId, level: decision.level, homeScope: decision.homeScope } };
}

function codeOf(error: unknown): string | null {
  const code = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : null;
}

/** A workflow named in the path, at the level the route's line in `ROUTE_LEVELS` asks. */
export async function reachWorkflow(access: AccessService, session: AuthSession, workflowId: string, route: string): Promise<WorkflowReach> {
  return reachOf(await access.workflow(session, workflowId, needOf(route)), session);
}

/**
 * A run named in the path. The caller's own run, or no run at all, is left to the route as it was;
 * another scope's run is reached only through a share of its workflow. A run the caller cannot reach
 * answers the 404 of no such run, so nobody learns that it exists.
 */
export async function reachRun(access: AccessService, service: ReachServices, session: AuthSession, runId: string, route: string): Promise<WorkflowReach> {
  const place = await service.placeOfRun(runId);
  if (!place || place.organizationId === resolveScopeId(session)) return own(session);
  return through(access, session, place, needOf(route), runNotFound);
}

/**
 * An approval step, for its answer. ⚠ A SHARE NEVER APPROVES. The level table keeps the route `home`
 * for that reason, and a share at any level only lets the caller reach the step (`view`): whether they
 * may answer is the approval's own rule, which names the owner and the approval's approvers and
 * refuses the member who started the run (`WorkflowsService.answerRight`).
 */
export async function reachStep(access: AccessService, service: ReachServices, session: AuthSession, stepId: string): Promise<WorkflowReach> {
  const place = await service.placeOfStep(stepId);
  if (!place || place.organizationId === resolveScopeId(session)) return own(session);
  try {
    return await through(access, session, place, "view", approvalNotFound);
  } catch (error) {
    // ⚠ NAMED IS ENOUGH TO REACH THE STEP, A SHARE IS NOT NEEDED: an approver of a personal workflow keeps
    // answering after the share ends (the answer still asks that they are the owner's teammate now). Only
    // this step, only a person signed in, only a personal scope: an organization's approvers are its members.
    const person = reachesTeamShares(session);
    // ⚠ AND A TEAMMATE OF THE OWNER NOW: one who left hears the same 404 as a stranger.
    if (codeOf(error) === "APPROVAL_NOT_FOUND" && person && place.organizationId.startsWith("personal:") && place.approvers.includes(session.user.id)
      && (await service.approverNow(place.organizationId, session.user.id))) {
      return { scope: place.organizationId, shared: null, named: true };
    }
    throw error;
  }
}

/**
 * The run list's scope: a filter naming a workflow shared with the caller lists that workflow's runs in
 * its owner's scope, and nothing else of the owner's. Anything else lists the caller's own as before.
 */
export async function reachRunList(access: AccessService, session: AuthSession, workflowId: string | undefined): Promise<WorkflowReach> {
  if (workflowId === undefined) return own(session);
  try {
    return reachOf(await access.workflow(session, workflowId, "view"), session);
  } catch {
    return own(session);
  }
}

/**
 * The level table's `home` routes that name a workflow or a run: a share at any level is refused
 * (403 `SHARE_LEVEL_TOO_LOW`) before the route reads or changes anything. The caller's own scope, and
 * a workflow or a run nobody shares, go on to the route, which answers as it always has.
 */
export async function assertHomeReach(
  access: AccessService,
  service: ReachServices,
  session: () => Promise<AuthSession>,
  method: string,
  route: string,
  params: Record<string, string | undefined>,
): Promise<void> {
  const key = `${method} ${route}`;
  if (ROUTE_LEVELS[key]?.need !== "home") return;
  if (params.workflowId !== undefined) {
    try {
      await access.workflow(await session(), params.workflowId, "home");
    } catch (error) {
      if (codeOf(error) !== "WORKFLOW_NOT_FOUND") throw error;
    }
  } else if (params.runId !== undefined) {
    await reachRun(access, service, await session(), params.runId, key);
  }
}

/** A workflow list entry with team sharing on: where it comes from and its teams, in one nested `sharing`. */
type Listed = WorkflowSummary & { sharing: ListSharing };

/**
 * The workflow list. With team sharing off, or for a key: `own`, the session's one scope, as before.
 * On, a person's own are their personal scope and the active organization, each entry saying which and
 * their own saying which teams they are shared with; then the workflows shared to their teams, once each
 * at the best level. A shared entry is read only: editing, deleting and exporting stay the owner's.
 */
export async function listWorkflows(shares: Pick<SharesService, "sharedOut" | "sharedWorkflows">, service: Pick<WorkflowsService, "list" | "unsaid">, session: AuthSession, own: WorkflowSummary[], period: unknown): Promise<WorkflowSummary[] | Listed[]> {
  if (!reachesTeamShares(session)) return own;
  const sharedWith = await shares.sharedOut(session, "workflow");
  if (sharedWith === null) return own;
  const mark = (list: WorkflowSummary[], origin: "personal" | "organization"): Listed[] =>
    list.map((workflow) => ({ ...workflow, sharing: { origin, ...(sharedWith.has(workflow.id) ? { sharedWith: sharedWith.get(workflow.id) } : {}) } }));
  const scope = resolveScopeId(session);
  const personal = `personal:${session.user.id}`;
  const listed = scope === personal ? mark(own, "personal") : [...mark(own, "organization"), ...mark(await service.list(personal, period), "personal")];
  const shared = await shares.sharedWorkflows(session);
  const byScope = new Map<string, Map<string, WorkflowSummary>>();
  for (const homeScope of new Set(shared.map((share) => share.homeScope))) {
    byScope.set(homeScope, new Map((await service.list(homeScope, period)).map((workflow) => [workflow.id, workflow])));
  }
  const found = shared.flatMap((share) => {
    const workflow = byScope.get(share.homeScope)?.get(share.workflowId);
    return workflow ? [{ share, workflow }] : [];
  });
  const unsaid = await service.unsaid(found.flatMap(({ workflow }) => (workflow.paused ? [workflow.paused.runId] : [])));
  for (const { share, workflow } of found) {
    listed.push({ ...workflowForSharedReader(workflow, unsaid), sharing: { origin: "team", share: { teamId: share.teamId, teamName: share.teamName, level: share.level } } });
  }
  return listed;
}

/**
 * The approvals waiting on a person. With team sharing off, or for a key: `own`, as before. On, after
 * them, those of their personal runs while an organization is active and those a teammate's personal
 * workflow names them in (`WorkflowsService.approvalsElsewhere`).
 */
export async function listApprovals<T>(shares: Pick<SharesService, "person">, service: { approvalsElsewhere(exceptScope: string, actor: WorkflowActor): Promise<T[]> }, session: AuthSession, actor: WorkflowActor, own: T[]): Promise<T[]> {
  if (!reachesTeamShares(session)) return own;
  try {
    await shares.person(session);
  } catch {
    return own;
  }
  return [...own, ...(await service.approvalsElsewhere(resolveScopeId(session), actor))];
}

/** The actor a route hands the service: through a share, a team member who manages nothing of the owner's. */
export function asMember(actor: WorkflowActor, reach: WorkflowReach): WorkflowActor {
  if (reach.shared) return { ...actor, canManage: false, viaTeam: { teamId: reach.shared.teamId } };
  return reach.named ? { ...actor, canManage: false } : actor;
}

/** What an action done through a share adds to its audit row: the team that let it through. Nothing in the caller's own scope. */
export function sharedVia(reach: WorkflowReach): Record<string, unknown> {
  if (reach.named) return { via: { named: true, homeScope: reach.scope } };
  return reach.shared ? { via: { teamId: reach.shared.teamId, level: reach.shared.level, homeScope: reach.shared.homeScope } } : {};
}

async function through(
  access: AccessService,
  session: AuthSession,
  place: { organizationId: string; workflowId: string },
  need: NeededLevel,
  notFound: () => AppException,
): Promise<WorkflowReach> {
  let reach: WorkflowReach;
  try {
    reach = reachOf(await access.workflow(session, place.workflowId, need), session);
  } catch (error) {
    if (codeOf(error) === "WORKFLOW_NOT_FOUND") throw notFound();
    throw error;
  }
  if (reach.scope !== place.organizationId) throw notFound();
  return reach;
}

function runNotFound(): AppException {
  return new AppException("RUN_NOT_FOUND", "Run not found", 404);
}

function approvalNotFound(): AppException {
  return new AppException("APPROVAL_NOT_FOUND", "Approval not found", 404);
}

/**
 * The scope a workflow is written in by its owner (edit, turn on or off, delete, export): its own home scope
 * when it is one of the caller's (`AccessService.ownScope`: their personal workflow while an organization is
 * active, with team sharing on), else the scope they act in, where the service answers the 404 of no such
 * workflow as it did. A share never writes: it falls to that 404 too.
 */
export async function ownWorkflowScope(access: AccessService, session: AuthSession, workflowId: string): Promise<string> {
  try {
    const decision = await access.workflow(session, workflowId, "home");
    if (decision.via === "own") return decision.homeScope;
  } catch (error) {
    if (!(error instanceof AppException) || (error.statusCode !== 403 && error.statusCode !== 404)) throw error;
  }
  return resolveScopeId(session);
}
