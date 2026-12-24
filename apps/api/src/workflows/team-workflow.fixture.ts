import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKFLOW_SCHEMA } from "@pdmux/core";
import type { AgentCommandAbility } from "@pdmux/protocol";
import { Elysia } from "elysia";
import type { DataSource } from "typeorm";

import { LiveOutputs } from "../agents/live-output";
import { AppException } from "../common/app-exception";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { AccessService, accessDependencies } from "../fleet/access";
import { ResourceShare } from "../fleet/resource-share.entity";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { SHARES } from "../shares/shares.http";
import { SharesService } from "../shares/shares.service";
import { TeamWorkflowMembers } from "./approval-named";
import type { StoppedLease, TypedSinceEnd } from "./run-leases";
import { approvalDecided, type QueueReason, type WorkflowEngine } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion, type WorkflowDecisionVia } from "./workflow.entity";
import { workflowHttpPlugin } from "./workflow.http";
import { WORKFLOWS, type WorkflowServices } from "./workflow.module-key";
import { WorkflowsService } from "./workflows.service";

/**
 * Workflows shared with a team, over the real REST routes, the real service, the real access decision
 * (`fleet/access.ts`) and its `resource_shares` rows in a SQLite file. The engine is a stand-in that
 * files a run as the real one does (`WorkflowEngine.createRun`): in the workflow's scope, owned by the
 * workflow's owner, started by whoever asked.
 *
 * People: `owner` owns the workflows (scope `personal:owner`); `member` and `other` are in team `t1`
 * with the owner; `stranger` is in `t2` alone. The workflow is shared with `t1` by `share()`.
 */
export const OWNER_SCOPE = "personal:owner";
const at = { x: 0, y: 0 };

export interface TeamFixture {
  db: DataSource;
  service: WorkflowsService;
  state: { sharing: boolean; teams: Record<string, string[]>; session: Record<string, unknown> };
  /** What the engine reports of the sessions a run held in which a person typed (`stoppedLeases`, `typedSinceEnd`). */
  leases: { stopped: StoppedLease[]; typed: TypedSinceEnd[] };
  /** Each audited request: its action, what it named, and who it was recorded under. */
  audited: Array<{ action: string; target: { type?: string; id?: string; metadata?: Record<string, unknown> }; by: string }>;
  /** Why a run waits, by its id, as the engine would say (`queueReasons`); empty unless a spec sets one. */
  queued: Map<string, QueueReason>;
  /** What running commands print, and what the agent of every host said of itself; `commands` null is no agent connected. */
  live: LiveOutputs;
  agent: { commands: AgentCommandAbility | null };
  /** What each run start asked the engine for. */
  starts: Array<{ workflowScope: string; workflowOwner: string; startedBy: string | null }>;
  as(userId: string, extra?: Record<string, unknown>): void;
  save(definition?: Record<string, unknown>): Promise<string>;
  share(workflowId: string, level: "view" | "run", teamId?: string): Promise<void>;
  unshare(workflowId: string): Promise<void>;
  start(workflowId: string, inputs?: Record<string, unknown>): Promise<Response>;
  waitingApproval(runId: string, approvers?: string[]): Promise<string>;
  run(runId: string): Promise<WorkflowRun>;
  step(stepId: string): Promise<WorkflowStep>;
  request(method: string, path: string, body?: unknown): Promise<Response>;
}

const made: Array<{ db: DataSource; root: string }> = [];

export async function cleanTeamFixtures(): Promise<void> {
  for (const { db, root } of made.splice(0)) {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  }
}

/** The fake teams' membership ids: one per person and team, as PodoKit's `teamMember.id`. */
function teamMemberIdsOf(state: TeamFixture["state"], userId: string): Map<string, string> {
  return new Map((state.teams[userId] ?? []).map((teamId) => [teamId, `tm-${userId}-${teamId}`]));
}

export function plainFlow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Deploy",
    inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
    edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
    ...extra,
  };
}

/** `over` stands in the product's services for what a spec brings itself (the files of a host). */
export async function teamFixture(over: Partial<PdmuxServices> = {}): Promise<TeamFixture> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-team-workflow-"));
  const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  made.push({ db, root });
  const repos = { workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun), steps: db.getRepository(WorkflowStep), notifyMemory: db.getRepository(WorkflowNotifyMemory) };
  const starts: TeamFixture["starts"] = [];
  const leases: TeamFixture["leases"] = { stopped: [], typed: [] };
  const queued = new Map<string, QueueReason>();
  const live = new LiveOutputs();
  const agent: TeamFixture["agent"] = { commands: { execOutput: true, jobs: false } };
  const engine = {
    applySchedule: async () => undefined,
    switched: async () => undefined,
    // No run here waits behind a limit unless a spec says why (`queued`); `run-queued-reason` specs read the real engine.
    drainEnd: async () => null,
    queueReasons: async (rows: ReadonlyArray<{ id: string }>) => new Map(rows.flatMap((row) => (queued.has(row.id) ? [[row.id, queued.get(row.id) as QueueReason] as const] : []))),
    // As the real `createRun` files it: the workflow's scope and owner, and who started it.
    createRun: async (input: Parameters<WorkflowEngine["createRun"]>[0]) => {
      starts.push({ workflowScope: input.workflow.organizationId, workflowOwner: input.workflow.ownerId, startedBy: input.startedBy?.id ?? null });
      const version = await repos.versions.findOneOrFail({ where: { workflowId: input.workflow.id, version: input.workflow.currentVersion } });
      const id = crypto.randomUUID();
      await repos.runs.insert({
        id, organizationId: input.workflow.organizationId, workflowId: input.workflow.id, versionId: version.id, version: version.version,
        ownerId: input.workflow.ownerId, ownerName: input.workflow.ownerName, ownerTier: null, trigger: input.trigger, deliveryId: input.deliveryId,
        status: "queued", revision: 0, inputs: input.inputs, triggerData: null, code: null, message: null,
        startedById: input.startedBy?.id ?? null, startedByName: input.startedBy?.name ?? null, startedAt: null, finishedAt: null,
        dryRun: input.dryRun === true, dryRunFiles: null, startedViaKeyId: input.startedViaKeyId ?? null,
      });
      return { run: await repos.runs.findOneOrFail({ where: { id } }), duplicate: false };
    },
    cancel: async (run: WorkflowRun) => {
      await repos.runs.update({ id: run.id }, { status: "cancelled", revision: run.revision + 1 });
      return repos.runs.findOneOrFail({ where: { id: run.id } });
    },
    decide: async (step: WorkflowStep, option: string, by: { id: string; name: string; via?: WorkflowDecisionVia }) => {
      const current = await repos.steps.findOneOrFail({ where: { id: step.id } });
      if (current.decision) throw approvalDecided(current);
      await repos.steps.update({ id: step.id }, { status: "succeeded", wakeKind: null, decision: { option, byId: by.id, byName: by.name, at: new Date().toISOString(), ...(by.via ? { via: by.via } : {}) } });
    },
    stoppedLeases: async () => leases.stopped,
    typedSinceEnd: async () => leases.typed,
    // A deleted workflow's dry-run files go with it (`WorkflowsService.remove`); none are kept here.
    leaveDryRunFiles: async () => undefined,
  } as unknown as WorkflowEngine;

  const state: TeamFixture["state"] = { sharing: true, teams: { owner: ["t1"], member: ["t1"], other: ["t1"], stranger: ["t2"] }, session: {} };
  const memberships = {
    teams: async (userId: string) => (state.teams[userId] ?? []).map((teamId) => ({ teamId, name: teamId, organizationId: "org-1", manager: false })),
  };
  const members = new TeamWorkflowMembers(
    { present: async () => new Set(), names: async () => new Map() },
    () => memberships,
    async () => state.sharing,
    async (ids) => new Map(ids.map((id) => [id, `Name of ${id}`])),
  );
  const service = new WorkflowsService(repos, engine, Date.now, undefined, members);
  // A share counts while its owner keeps the membership they shared from (`fleet/team-member-ids.ts`).
  const access = new AccessService({ ...accessDependencies(db, () => memberships, async () => state.sharing), teamMemberIds: async (userId) => teamMemberIdsOf(state, userId) });
  const audited: TeamFixture["audited"] = [];
  const services = new ServiceRegistry();
  services.register(SHARES, new SharesService({ dataSource: db, memberships: () => ({ ...memberships, canManageTeam: async () => false }), enabled: async () => state.sharing, audit: async () => undefined, teamMemberIds: async (userId) => teamMemberIdsOf(state, userId) }));
  services.register(PDMUX, {
    database: { assertReady: () => undefined },
    audit: { record: async () => undefined, recordRequest: async (action: string, _request: unknown, session: { user: { id: string } }, target: TeamFixture["audited"][number]["target"]) => { audited.push({ action, target, by: session.user.id }); } },
    auth: { requireSession: async () => state.session },
    access,
    agentExec: { live },
    agentRegistry: { isConnected: () => agent.commands !== null, commandAbility: () => agent.commands },
    ...over,
  } as unknown as PdmuxServices);
  services.register(WORKFLOWS, { service, ais: undefined as never, drain: {} as never, engine, enabled: async () => true, isServerAdmin: async () => false } as WorkflowServices);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { error: { code: error.code } };
      }
      return undefined;
    })
    .use(workflowHttpPlugin({ services } as AppContext));

  const fixture: TeamFixture = {
    db, service, state, audited, starts, leases, queued, live, agent,
    as(userId, extra = {}) {
      state.session = { user: { id: userId, name: `Name of ${userId}`, email: `${userId}@example.com`, role: "user" }, session: { activeOrganizationId: null }, ...extra };
    },
    async save(definition = plainFlow()) {
      const before = state.session;
      fixture.as("owner");
      const response = await fixture.request("POST", "/workflows", { definition });
      state.session = before;
      if (response.status !== 201) throw new Error(`save answered ${response.status}: ${await response.text()}`);
      return ((await response.json()) as { id: string }).id;
    },
    async share(workflowId, level, teamId = "t1") {
      await db.getRepository(ResourceShare).insert({ id: crypto.randomUUID(), resourceType: "workflow", hostId: null, sessionKey: null, workflowId, homeScope: OWNER_SCOPE, teamId, level, grantedBy: "owner", ownerTeamMemberId: teamMemberIdsOf(state, "owner").get(teamId) ?? null });
    },
    async unshare(workflowId) {
      await db.getRepository(ResourceShare).delete({ workflowId });
    },
    start: (workflowId, inputs = {}) => fixture.request("POST", `/workflows/${workflowId}/runs`, { inputs }),
    async waitingApproval(runId, approvers = []) {
      const id = crypto.randomUUID();
      await repos.steps.insert({
        id, runId, organizationId: OWNER_SCOPE, nodeId: "gate", nodeType: "approval", status: "waiting", attempt: 1, wakes: 0, branch: null,
        output: { title: "Ship?", message: "m", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }], ...(approvers.length > 0 ? { approvers } : {}) },
        code: null, message: null, hostId: null, wakeKind: "approval", wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null,
        carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: null,
      });
      return id;
    },
    run: (runId) => repos.runs.findOneOrFail({ where: { id: runId } }),
    step: (stepId) => repos.steps.findOneOrFail({ where: { id: stepId } }),
    request: (method, path, body) => app.handle(new Request(`http://localhost${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    })),
  };
  fixture.as("owner");
  return fixture;
}
