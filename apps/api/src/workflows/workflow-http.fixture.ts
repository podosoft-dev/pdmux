import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import type { DataSource } from "typeorm";

import { programCatalog } from "../ai-programs/ai-program-profiles";
import { WorkflowAisService } from "../ais/workflow-ais.service";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { apiKeySessionRecord } from "../auth/api-key-policy";
import { AppException } from "../common/app-exception";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { AccessService } from "../fleet/access";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { KeyPermissionsService } from "../key-permissions/key-permissions.service";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { recordNodeRun } from "./node-run";
import { approvalDecided, type WorkflowEngine } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion, type WorkflowDecisionVia } from "./workflow.entity";
import { workflowHttpPlugin } from "./workflow.http";
import { WORKFLOWS, type WorkflowServices } from "./workflow.module-key";
import type { WorkflowDrain } from "./workflow-drain";
import { WorkflowsService } from "./workflows.service";

/**
 * The REST routes of workflows over a real service, a stand-in engine and a SQLite file, shared by
 * the spec files of the REST door (`workflow.http.spec.ts` and the files of one feature each).
 */
export const ORG = "personal:owner";
export const at = { x: 0, y: 0 };

export interface Fixture {
  db: DataSource;
  root: string;
  service: WorkflowsService;
  /** `admins`: who is a server administrator now, as a key's approval right asks (`approval-right.ts`). */
  state: { enabled: boolean; session: Record<string, unknown>; admins: Set<string> };
  queued: string[];
  /** The `enabled` of each workflow the service asked the engine to arm a schedule for. */
  armed: boolean[];
  /** Each audited request: its action and what it named. */
  audited: Array<{ action: string; target: unknown }>;
  /** The session each audited request was recorded under: who did it. */
  auditedBy: unknown[];
  /** The organization's members, as the service asks about an approval's named approvers. */
  members: Set<string>;
  handle(path: string, body: string, headers?: Record<string, string>): Promise<Response>;
  get(path: string): Promise<Response>;
  put(path: string, body: string): Promise<Response>;
  patch(path: string, body: string): Promise<Response>;
  delete(path: string): Promise<Response>;
}

const fixtures: Fixture[] = [];

/** Closes and removes every fixture made since the last call: each spec file passes it to `afterEach`. */
export async function cleanFixtures(): Promise<void> {
  for (const fixture of fixtures.splice(0)) {
    await fixture.db.destroy();
    await rm(fixture.root, { recursive: true, force: true });
  }
}

/** What the routes are mounted on: the service behind them, who is signed in, and where the audit goes. */
export interface WorkflowDoor {
  service: WorkflowsService;
  /** The check of a key's extra permissions; only the routes that ask for one need it. */
  permissions?: Pick<KeyPermissionsService, "require">;
  drain?: WorkflowDrain;
  ais?: WorkflowAisService;
  engine: WorkflowEngine;
  state: Pick<Fixture["state"], "enabled" | "session" | "admins">;
  audited: Fixture["audited"];
  auditedBy: unknown[];
}

/**
 * The access decision with team sharing off, as these routes had before it: the caller's own scope
 * alone. The shares themselves are `team-workflow.fixture.ts`'s.
 */
export function ownScopeAccess(service: Pick<WorkflowsService, "placeOfWorkflow">): AccessService {
  return new AccessService({ hostScope: async () => null, workflowScope: (id) => service.placeOfWorkflow(id), reportsSession: async () => false, sharesOf: async () => [], teamMemberIds: async () => new Map(), memberships: () => undefined, enabled: async () => false });
}

/** The REST routes over `door`, answering a refusal with its status and its code. */
export function workflowRoutes({ service, permissions, drain, ais, engine, state, audited, auditedBy }: WorkflowDoor): (request: Request) => Promise<Response> {
  const services = new ServiceRegistry();
  services.register(PDMUX, { keyPermissions: permissions, access: ownScopeAccess(service), database: { assertReady: () => undefined }, audit: { record: async () => undefined, recordRequest: async (action: string, _request: unknown, session: unknown, target: unknown) => { audited.push({ action, target }); auditedBy.push(session); } },
    auth: {
      requireSession: async () => state.session,
      // As `AuthService.requireAdmin` decides: an administrator, and over a key an `admin` one.
      requireAdmin: async () => {
        const { user, apiKey } = state.session as { user: { role?: string }; apiKey?: { tier: string } };
        if (apiKey && apiKey.tier !== "admin") throw new AppException("API_KEY_FORBIDDEN", "This API key cannot do that", 403);
        if (user.role !== "admin") throw new AppException("ADMIN_REQUIRED", "Administrator access is required", 403);
        return state.session;
      },
    } } as unknown as PdmuxServices);
  services.register(WORKFLOWS, { service, drain, ais, engine, enabled: async () => state.enabled, isServerAdmin: async (userId: string) => state.admins.has(userId) } as WorkflowServices);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        // As the server answers (app.ts), without the sentence.
        return { error: { code: error.code, ...(error.details !== undefined ? { details: error.details } : {}) } };
      }
      return undefined;
    })
    .use(workflowHttpPlugin({ services } as AppContext));
  return async (request) => app.handle(request);
}

/**
 * The webhook route over a real service and a stand-in engine that records runs as
 * the real one does (one per delivery id) and queues nothing.
 */
export async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-workflow-http-"));
  const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  const repos = { workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun), steps: db.getRepository(WorkflowStep), notifyMemory: db.getRepository(WorkflowNotifyMemory) };
  const queued: string[] = [];
  const armed: boolean[] = [];
  const engine = {
    applySchedule: async (workflow: { enabled: boolean }) => { armed.push(workflow.enabled); },
    switched: async () => undefined,
    createRun: async (input: Parameters<WorkflowEngine["createRun"]>[0]) => {
      const version = await repos.versions.findOneOrFail({ where: { workflowId: input.workflow.id, version: input.workflow.currentVersion } });
      const id = crypto.randomUUID();
      try {
        await repos.runs.insert({
          id, organizationId: ORG, workflowId: input.workflow.id, versionId: version.id, version: version.version, ownerId: "owner", ownerName: "Owner",
          ownerTier: null, trigger: input.trigger, deliveryId: input.deliveryId, status: "pending", revision: 0, inputs: input.inputs, triggerData: null,
          code: null, message: null, startedById: null, startedByName: null, startedAt: null, finishedAt: null, dryRun: input.dryRun === true, dryRunFiles: input.dryRunFiles === true ? "kept" : null,
          subjectKey: input.subject?.key ?? null, subjectUrl: input.subject?.url ?? null,
          startedViaKeyId: input.startedViaKeyId ?? null,
        });
      } catch {
        const existing = await repos.runs.findOneOrFail({ where: { workflowId: input.workflow.id, deliveryId: input.deliveryId ?? "" } });
        return { run: existing, duplicate: true };
      }
      queued.push(id);
      return { run: await repos.runs.findOneOrFail({ where: { id } }), duplicate: false };
    },
    // As the real one records a run of one node, by the function it records it with; nothing runs it here.
    createNodeRun: async (input: Parameters<WorkflowEngine["createNodeRun"]>[0]) => {
      const version = await repos.versions.findOneOrFail({ where: { workflowId: input.workflow.id, version: input.workflow.currentVersion } });
      const run = await recordNodeRun(repos, {
        id: crypto.randomUUID(), organizationId: ORG, workflowId: input.workflow.id, versionId: version.id, version: version.version, ownerId: "owner", ownerName: "Owner",
        trigger: "manual", status: "queued", revision: 0, inputs: input.inputs, triggerData: input.triggerData, definition: JSON.stringify(input.definition), onlyNodeId: input.nodeId, dryRun: true, startedViaKeyId: input.startedViaKeyId,
      }, input.steps, new Date());
      queued.push(run.id);
      return run;
    },
    // As the real one records a continue: a new run that names the run and the step it continues.
    continueRun: async (input: Parameters<WorkflowEngine["continueRun"]>[0]) => {
      const id = crypto.randomUUID();
      const { workflowId, versionId, version, ownerId, ownerName, inputs } = input.from;
      await repos.runs.insert({
        id, organizationId: ORG, workflowId, versionId, version, ownerId, ownerName, ownerTier: null, trigger: "continue", deliveryId: null, status: "queued",
        revision: 0, inputs, triggerData: null, code: null, message: null, startedById: input.startedBy.id, startedByName: input.startedBy.name,
        continuedFromRunId: input.from.id, continuedFromNodeId: input.nodeId, startedAt: null, finishedAt: null,
      });
      queued.push(id);
      return repos.runs.findOneOrFail({ where: { id } });
    },
    // As the real one records an answer: the first wins, and a later one is told who gave it.
    decide: async (step: WorkflowStep, option: string, by: { id: string; name: string; via?: WorkflowDecisionVia }) => {
      const current = await repos.steps.findOneOrFail({ where: { id: step.id } });
      if (current.decision) throw approvalDecided(current);
      await repos.steps.update({ id: step.id }, { status: "succeeded", wakeKind: null, decision: { option, byId: by.id, byName: by.name, at: new Date().toISOString(), ...(by.via ? { via: by.via } : {}) } });
    },
    // A person's changes to a running run. The real ones move the run; these only answer, so a
    // test can read what each route gives back.
    pause: async () => undefined,
    resume: async () => undefined,
    editRun: async (_run: WorkflowRun, _revision: number, edit: { nodeId: string }) => ({ nodeId: edit.nodeId, fields: [] }),
    retryStep: async () => ({ outcome: "retried" }),
    skipStep: async () => undefined,
    // As the real one answers a trace's pattern, with no deadline: no test here has a pattern that takes long.
    tracePattern: async (_organizationId: string, _workflowId: string, pattern: string, subject: string) => ({ ok: true, value: new RegExp(pattern).test(subject) }),
    // As the real one starts a run in line: only one that is, at the revision the person saw.
    startNow: async (run: WorkflowRun, expected: number) => {
      if (run.revision !== expected) throw new AppException("RUN_REVISION_CHANGED", "The run has moved on", 409);
      const moved = await repos.runs.update({ id: run.id, status: "queued", lockWaiting: true, revision: expected }, { status: "running", lockWaiting: false, lockTakenAt: new Date(), revision: expected + 1 });
      if (!moved.affected) throw new AppException("GROUP_NOT_WAITING", "This run is not waiting for its lock group", 409);
      return { run: await repos.runs.findOneOrFail({ where: { id: run.id } }), ahead: ["run-ahead"] };
    },
    // No run here waits behind a limit, so none has a reason to show; `queue-reasons` specs read the real one.
    drainEnd: async () => null,
    queueReasons: async () => new Map(),
    // No run here holds a session; `held-session.fixture.ts` has the real leases.
    stoppedLeases: async () => [],
      typedSinceEnd: async () => [],
    // As the real one stops a clean-up: only one that is running.
    stopCleanup: async (run: WorkflowRun) => {
      const moved = await repos.runs.update({ id: run.id, cleanupStatus: "running" }, { cleanupStatus: "cancelled" });
      if (!moved.affected) throw new AppException("CLEANUP_NOT_RUNNING", "This run has no clean-up running", 409);
      return repos.runs.findOneOrFail({ where: { id: run.id } });
    },
  } as unknown as WorkflowEngine;
  const audited: Array<{ action: string; target: unknown }> = [];
  const auditedBy: unknown[] = [];
  const members = new Set(["owner", "reviewer"]);
  const service = new WorkflowsService(repos, engine, Date.now, undefined, {
    present: async (_organizationId, ids) => new Set(ids.filter((id) => members.has(id))),
    names: async (_organizationId, ids) => new Map(ids.filter((id) => members.has(id)).map((id) => [id, `Name of ${id}`])),
  });
  // The person signed in: an administrator of the fleet `ORG`.
  const person = { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } };
  const state = { enabled: true, session: person as Record<string, unknown>, admins: new Set(["owner"]) };
  const ais = new WorkflowAisService(db, async () => programCatalog([]), new AutomationSlots(db, db.getRepository(AutomationSlot)));
  const handler = workflowRoutes({ service, permissions: new KeyPermissionsService(db, async (userId) => state.admins.has(userId)), ais, engine, state, audited, auditedBy });
  const made: Fixture = {
    db, root, service, state, queued, armed, audited, auditedBy, members,
    handle: (path, body, headers = {}) => handler(new Request(`http://localhost${path}`, { method: "POST", body, headers: { "content-type": "application/json", ...headers } })),
    get: (path) => handler(new Request(`http://localhost${path}`)),
    put: (path, body) => handler(new Request(`http://localhost${path}`, { method: "PUT", body, headers: { "content-type": "application/json" } })),
    patch: (path, body) => handler(new Request(`http://localhost${path}`, { method: "PATCH", body, headers: { "content-type": "application/json" } })),
    delete: (path) => handler(new Request(`http://localhost${path}`, { method: "DELETE" })),
  };
  fixtures.push(made);
  return made;
}

export function mcpOf(f: Fixture, tier: "read" | "admin", key: { keyId: string; keyName: string; canApprove: boolean } = { keyId: "tok-1", keyName: "laptop", canApprove: false }, audit: (row: unknown) => void = () => undefined): ApiFleetGateway {
  return new ApiFleetGateway(
    { userId: "owner", organizationId: ORG, tier, effectiveTier: tier, credential: "api-key", ...key },
    { hosts: {} as never, hostServices: {} as never, metrics: {} as never, git: {} as never, enrollments: {} as never, exec: {} as never, updates: {} as never, origin: "https://pdmux.example.test", scopeLabel: "my fleet", audit,
      workflows: { service: f.service, enabled: async () => true, programs: { catalog: async () => [] } as never, connections: { list: async () => [] } as never, nameOf: async () => "Owner" } },
  );
}

/** The session a personal API key gets on the REST API, as the auth layer builds it (`AuthService`). */
export function withKey(f: Fixture, keyId: string, name: string, scopes: string[] = [], tier: "read" | "write" | "admin" = "write"): void {
  const identity = { keyId, name, userId: "owner", tier, scopes, organizationId: ORG };
  f.state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: apiKeySessionRecord(identity, new Date(Date.now() + 60_000)), apiKey: identity };
}
