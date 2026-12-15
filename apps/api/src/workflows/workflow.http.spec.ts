import { afterEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import type { DataSource } from "typeorm";

import { applyRunEdit, boxesOf, layoutPositions, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";

import { apiKeySessionRecord } from "../auth/api-key-policy";
import { AppException } from "../common/app-exception";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { API_KEY_PREFIX } from "@podosoft/podokit-contracts";
import { approvalKeyNotAllowed, approvalSkipNeedsPerson, WORKFLOW_APPROVE_SCOPE } from "../mcp/approval-right";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { PodokitKeyIdentities } from "../mcp/podokit-key-identity";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { WORKFLOW_DOCUMENTED_HTTP_ROUTES, WORKFLOW_HTTP_ROUTES } from "./workflow.contract";
import { approvalDecided, type WorkflowEngine } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion, type WorkflowDecisionVia } from "./workflow.entity";
import { workflowHttpPlugin } from "./workflow.http";
import { WORKFLOWS, type WorkflowServices } from "./workflow.module-key";
import { runForReader, WEBHOOK_BODY_MAX, WorkflowsService, type RunDetail } from "./workflows.service";

const ORG = "personal:owner";
const at = { x: 0, y: 0 };

describe("workflow routes", () => {
  it("serves exactly the routes its contract lists, in the documented form", () => {
    const services = new ServiceRegistry();
    services.register(PDMUX, {} as PdmuxServices);
    services.register(WORKFLOWS, {} as WorkflowServices);
    const routes = ((workflowHttpPlugin({ services } as AppContext) as Elysia).routes as { method: string; path: string }[])
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    expect(routes).toEqual([...WORKFLOW_HTTP_ROUTES].sort());
    expect(WORKFLOW_DOCUMENTED_HTTP_ROUTES).toContain("POST /workflows/hooks/{token}");
  });
});

interface Fixture {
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
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.db.destroy();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

/**
 * The webhook route over a real service and a stand-in engine that records runs as
 * the real one does (one per delivery id) and queues nothing.
 */
async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-workflow-http-"));
  const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  const repos = { workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun), steps: db.getRepository(WorkflowStep), notifyMemory: db.getRepository(WorkflowNotifyMemory) };
  const queued: string[] = [];
  const armed: boolean[] = [];
  const engine = {
    applySchedule: async (workflow: { enabled: boolean }) => { armed.push(workflow.enabled); },
    createRun: async (input: Parameters<WorkflowEngine["createRun"]>[0]) => {
      const version = await repos.versions.findOneOrFail({ where: { workflowId: input.workflow.id, version: input.workflow.currentVersion } });
      const id = crypto.randomUUID();
      try {
        await repos.runs.insert({
          id, organizationId: ORG, workflowId: input.workflow.id, versionId: version.id, version: version.version, ownerId: "owner", ownerName: "Owner",
          ownerTier: null, trigger: input.trigger, deliveryId: input.deliveryId, status: "pending", revision: 0, inputs: input.inputs, triggerData: null,
          code: null, message: null, startedById: null, startedByName: null, startedAt: null, finishedAt: null, dryRun: input.dryRun === true,
          startedViaKeyId: input.startedViaKeyId ?? null,
        });
      } catch {
        const existing = await repos.runs.findOneOrFail({ where: { workflowId: input.workflow.id, deliveryId: input.deliveryId ?? "" } });
        return { run: existing, duplicate: true };
      }
      queued.push(id);
      return { run: await repos.runs.findOneOrFail({ where: { id } }), duplicate: false };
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
  const services = new ServiceRegistry();
  services.register(PDMUX, { database: { assertReady: () => undefined }, audit: { record: async () => undefined, recordRequest: async (action: string, _request: unknown, session: unknown, target: unknown) => { audited.push({ action, target }); auditedBy.push(session); } },
    auth: { requireSession: async () => state.session } } as unknown as PdmuxServices);
  services.register(WORKFLOWS, { service, engine, enabled: async () => state.enabled, isServerAdmin: async (userId: string) => state.admins.has(userId) } as WorkflowServices);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { error: { code: error.code } };
      }
      return undefined;
    })
    .use(workflowHttpPlugin({ services } as AppContext));
  const made: Fixture = {
    db, root, service, state, queued, armed, audited, auditedBy, members,
    handle: (path, body, headers = {}) => app.handle(new Request(`http://localhost${path}`, { method: "POST", body, headers: { "content-type": "application/json", ...headers } })),
    get: (path) => app.handle(new Request(`http://localhost${path}`)),
    put: (path, body) => app.handle(new Request(`http://localhost${path}`, { method: "PUT", body, headers: { "content-type": "application/json" } })),
  };
  fixtures.push(made);
  return made;
}

async function hook(f: Fixture, signature: boolean): Promise<{ path: string; secret: string | null }> {
  const workflow = await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, {
    schema: WORKFLOW_SCHEMA,
    name: "On push",
    inputs: [],
    nodes: [{ id: "start", type: "trigger.webhook", config: { signature }, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
    edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
  });
  const { url, secret } = await f.service.rotateWebhook(ORG, workflow.id, { id: "owner", name: "Owner", canManage: true });
  return { path: url.replace(/^\/api/, ""), secret };
}

describe("[TC-PDMCP-110] a workflow saved turned off starts nothing until a person turns it on", () => {
  it("is stored off, its webhook starts no run, and turning it on lets the next delivery through", async () => {
    const f = await fixture();
    const owner = { id: "owner", name: "Owner", canManage: true };
    const workflow = await f.service.create(ORG, owner, {
      schema: WORKFLOW_SCHEMA,
      name: "Saved off",
      inputs: [],
      nodes: [{ id: "start", type: "trigger.webhook", config: { signature: false }, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
      edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
    }, { enabled: false });
    expect(workflow.enabled).toBe(false);
    const { url } = await f.service.rotateWebhook(ORG, workflow.id, owner);
    const path = url.replace(/^\/api/, "");
    const refused = await f.handle(path, "{}", { "x-github-delivery": "d-off" });
    expect(refused.status).toBe(409);
    expect(await f.db.getRepository(WorkflowRun).count()).toBe(0);
    await f.service.setEnabled(ORG, workflow.id, owner, true);
    expect((await f.handle(path, "{}", { "x-github-delivery": "d-on" })).status).toBe(202);
  });
});

describe("[TC-PDFLOW-021] a webhook is answered at once and a redelivery makes no second run", () => {
  it("answers 202 with the run id, and the same delivery id returns that run", async () => {
    const f = await fixture();
    const { path } = await hook(f, false);
    const first = await f.handle(path, JSON.stringify({ ref: "main" }), { "x-github-delivery": "d-1" });
    expect(first.status).toBe(202);
    const body = (await first.json()) as { runId: string; status: string; duplicate: boolean };
    expect(body).toMatchObject({ status: "pending", duplicate: false });
    const again = await f.handle(path, JSON.stringify({ ref: "main" }), { "x-github-delivery": "d-1" });
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual({ runId: body.runId, status: "pending", duplicate: true });
    expect(await f.db.getRepository(WorkflowRun).count()).toBe(1);
    expect(f.queued).toEqual([body.runId]);
  });

  it("refuses a bad signature, an oversized body, an unknown token, and everything while workflows are off", async () => {
    const f = await fixture();
    const { path, secret } = await hook(f, true);
    const payload = JSON.stringify({ ref: "main" });
    const sign = (text: string): string => `sha256=${createHmac("sha256", secret ?? "").update(text).digest("hex")}`;
    expect((await f.handle(path, payload)).status).toBe(401);
    expect((await f.handle(path, payload, { "x-hub-signature-256": sign("other") })).status).toBe(401);
    expect((await f.handle(path, payload, { "x-hub-signature-256": sign(payload) })).status).toBe(202);
    const big = JSON.stringify({ pad: "x".repeat(WEBHOOK_BODY_MAX) });
    expect((await f.handle(path, big, { "x-hub-signature-256": sign(big) })).status).toBe(413);
    expect((await f.handle("/workflows/hooks/nottherealtokennottherealtoken", payload)).status).toBe(404);
    f.state.enabled = false;
    expect((await f.handle(path, payload, { "x-hub-signature-256": sign(payload) })).status).toBe(403);
    expect(await f.db.getRepository(WorkflowRun).count()).toBe(1);
  });
});

describe("[TC-PDFLOW-055] an imported workflow is saved turned off", () => {
  const document = (): Record<string, unknown> => ({
    schema: WORKFLOW_SCHEMA,
    name: "Imported",
    inputs: [],
    nodes: [{ id: "start", type: "trigger.schedule", config: { cron: "*/5 * * * *" }, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
    edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
  });
  const stored = async (f: Fixture, response: Response): Promise<Workflow> => {
    const { id } = (await response.json()) as { id: string };
    return f.db.getRepository(Workflow).findOneOrFail({ where: { id } });
  };

  it("stores it off and arms no schedule unless the body says enabled", async () => {
    const f = await fixture();
    const off = await f.handle("/workflows/import", JSON.stringify(document()));
    expect(off.status).toBe(201);
    expect((await stored(f, off)).enabled).toBe(false);
    expect(f.armed).toEqual([false]);

    const on = await f.handle("/workflows/import", JSON.stringify({ ...document(), enabled: true }));
    expect(on.status).toBe(201);
    expect((await stored(f, on)).enabled).toBe(true);
    expect(f.armed).toEqual([false, true]);

    const bad = await f.handle("/workflows/import", JSON.stringify({ ...document(), enabled: "yes" }));
    expect(bad.status).toBe(400);
  });
});

describe("[TC-PDFLOW-066] a turned-off workflow is tried by hand only by a person", () => {
  it("lets a signed-in person start it, and refuses the same request made with a personal API key", async () => {
    const f = await fixture();
    const owner = { id: "owner", name: "Owner", canManage: true };
    const workflow = await f.service.create(ORG, owner, {
      schema: WORKFLOW_SCHEMA,
      name: "Off",
      inputs: [],
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
      edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
    }, { enabled: false });

    const person = await f.handle(`/workflows/${workflow.id}/runs`, "{}");
    expect(person.status).toBe(202);
    expect(f.queued).toHaveLength(1);

    // The session a personal API key gets, as the auth layer builds it.
    const keySession = apiKeySessionRecord({ keyId: "key-1", name: "ci", userId: "owner", tier: "write", scopes: [], organizationId: ORG }, new Date(Date.now() + 60_000));
    f.state.session = { ...f.state.session, session: keySession };
    const key = await f.handle(`/workflows/${workflow.id}/runs`, "{}");
    expect(key.status).toBe(409);
    expect(await key.json()).toEqual({ error: { code: "WORKFLOW_DISABLED" } });
    expect(f.queued).toHaveLength(1);
  });
});

describe("[TC-PDFLOW-271] a person starts a dry run from the start route, and it is audited", () => {
  it("starts it only when asked, says so on the run and in the audit, and refuses a flag that is not true or false", async () => {
    const f = await fixture();
    const owner = { id: "owner", name: "Owner", canManage: true };
    const workflow = await f.service.create(ORG, owner, {
      schema: WORKFLOW_SCHEMA,
      name: "Try",
      inputs: [],
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
      edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
    });
    const dry = await f.handle(`/workflows/${workflow.id}/runs`, JSON.stringify({ dryRun: true }));
    expect(dry.status).toBe(202);
    const { run } = (await dry.json()) as { run: { id: string; dryRun?: boolean } };
    expect(run.dryRun).toBe(true);
    expect(f.audited.at(-1)).toEqual({ action: "workflow.run.request", target: { type: "workflow", id: workflow.id, metadata: { runId: run.id, inputKeys: [], dryRun: true } } });
    const listed = (await (await f.get(`/workflows/runs?workflowId=${workflow.id}`)).json()) as { runs: Array<{ id: string; dryRun?: boolean }> };
    expect(listed.runs.find((entry) => entry.id === run.id)?.dryRun).toBe(true);

    // Not asked: the start, its answer and its audit are what they always were.
    const plain = await f.handle(`/workflows/${workflow.id}/runs`, "{}");
    const ordinary = (await plain.json()) as { run: Record<string, unknown> };
    expect(ordinary.run).not.toHaveProperty("dryRun");
    expect(f.audited.at(-1)).toEqual({ action: "workflow.run.request", target: { type: "workflow", id: workflow.id, metadata: { runId: ordinary.run.id, inputKeys: [] } } });

    expect((await f.handle(`/workflows/${workflow.id}/runs`, JSON.stringify({ dryRun: "yes" }))).status).toBe(400);
    expect(await f.db.getRepository(WorkflowRun).count()).toBe(2);
  });
});

describe("[TC-PDFLOW-079] continuing a run is held to who may start the workflow, like a start by hand", () => {
  it("answers 202 with the new run, refuses a personal API key on a turned-off workflow, and refuses a bad step id", async () => {
    const f = await fixture();
    const owner = { id: "owner", name: "Owner", canManage: true };
    const workflow = await f.service.create(ORG, owner, {
      schema: WORKFLOW_SCHEMA,
      name: "Off",
      inputs: [],
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
      edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
    }, { enabled: false });
    expect((await f.handle(`/workflows/${workflow.id}/runs`, "{}")).status).toBe(202);
    const runs = f.db.getRepository(WorkflowRun);
    const [first] = await runs.find();
    await runs.update({ id: first?.id ?? "" }, { status: "failed" });

    const person = await f.handle(`/workflows/runs/${first?.id}/continue`, JSON.stringify({ nodeId: "later" }));
    expect(person.status).toBe(202);
    const { run } = (await person.json()) as { run: { id: string; trigger: string; continuedFrom: unknown } };
    expect(run).toMatchObject({ trigger: "continue", continuedFrom: { runId: first?.id, nodeId: "later" } });
    expect((await f.handle(`/workflows/runs/${first?.id}/continue`, JSON.stringify({ nodeId: "{{ x }}" }))).status).toBe(400);

    const keySession = apiKeySessionRecord({ keyId: "key-1", name: "ci", userId: "owner", tier: "write", scopes: [], organizationId: ORG }, new Date(Date.now() + 60_000));
    f.state.session = { ...f.state.session, session: keySession };
    const key = await f.handle(`/workflows/runs/${first?.id}/continue`, JSON.stringify({ nodeId: "later" }));
    expect(key.status).toBe(409);
    expect(await key.json()).toEqual({ error: { code: "WORKFLOW_DISABLED" } });
    expect(await runs.count()).toBe(2);

    f.state.enabled = false;
    expect((await f.handle(`/workflows/runs/${first?.id}/continue`, JSON.stringify({ nodeId: "later" }))).status).toBe(403);
  });
});

describe("[TC-PDFLOW-087] a person stops a run's clean-up through its own route", () => {
  it("answers with the run, its end unchanged and its clean-up cancelled, only while the clean-up runs and only for who may change the run", async () => {
    const f = await fixture();
    const owner = { id: "owner", name: "Owner", canManage: true };
    const workflow = await f.service.create(ORG, owner, {
      schema: WORKFLOW_SCHEMA,
      name: "Cleans up",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: at },
        { id: "later", type: "delay", config: { ms: 1_000 }, position: at },
        { id: "clean", type: "cleanup.start", config: {}, position: at },
        { id: "wait", type: "delay", config: { ms: 60_000 }, position: at },
      ],
      edges: [{ id: "e1", from: "start", to: "later", when: "success" }, { id: "c1", from: "clean", to: "wait", when: "success" }],
    });
    expect((await f.handle(`/workflows/${workflow.id}/runs`, "{}")).status).toBe(202);
    const runs = f.db.getRepository(WorkflowRun);
    const [run] = await runs.find();
    await runs.update({ id: run?.id ?? "" }, { status: "failed", code: "EXIT_CODE", cleanupStatus: "running" });

    // Stopping needs no switch, as a cancel needs none.
    f.state.enabled = false;
    const stopped = await f.handle(`/workflows/runs/${run?.id}/cleanup/stop`, "");
    expect(stopped.status).toBe(200);
    expect(((await stopped.json()) as { run: unknown }).run).toMatchObject({ id: run?.id, status: "failed", code: "EXIT_CODE", cleanup: { status: "cancelled", deadlineAt: null } });
    expect(f.audited.at(-1)).toEqual({ action: "workflow.run.cleanup.stop", target: { type: "workflow-run", id: run?.id, metadata: { workflowId: workflow.id } } });
    const again = await f.handle(`/workflows/runs/${run?.id}/cleanup/stop`, "");
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: { code: "CLEANUP_NOT_RUNNING" } });

    await runs.update({ id: run?.id ?? "" }, { cleanupStatus: "running" });
    f.state.session = { user: { id: "member", name: "Member", role: "user" }, session: { activeOrganizationId: ORG } };
    expect((await f.handle(`/workflows/runs/${run?.id}/cleanup/stop`, "")).status).toBe(403);
    expect((await runs.findOneOrFail({ where: { id: run?.id ?? "" } })).cleanupStatus).toBe("running");
  });
});

describe("[TC-PDFLOW-093] runs handed over to a person are listed by their own status", () => {
  it("filters the runs list by handed-over, and still refuses a status nobody has", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, {
      schema: WORKFLOW_SCHEMA,
      name: "Hands over",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: at },
        { id: "person", type: "handoff", config: { message: "Look at the build" }, position: at },
      ],
      edges: [{ id: "e1", from: "start", to: "person", when: "success" }],
    });
    expect((await f.handle(`/workflows/${workflow.id}/runs`, "{}")).status).toBe(202);
    expect((await f.handle(`/workflows/${workflow.id}/runs`, "{}")).status).toBe(202);
    const runs = f.db.getRepository(WorkflowRun);
    const [first] = await runs.find({ order: { createdAt: "ASC" } });
    await runs.update({ id: first?.id ?? "" }, { status: "handed-over" });

    const listed = await f.get("/workflows/runs?status=handed-over");
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { runs: Array<{ id: string; status: string }> }).runs.map((run) => [run.id, run.status])).toEqual([[first?.id, "handed-over"]]);
    expect((await f.get("/workflows/runs?status=handed")).status).toBe(400);
  });
});

describe("[TC-PDFLOW-099] default branches are saved, exported and imported with the workflow, and checked when saved", () => {
  const document = (defaults: Record<string, unknown>): Record<string, unknown> => ({
    schema: WORKFLOW_SCHEMA,
    name: "Defaults",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "later", type: "delay", config: { ms: 1_000 }, position: at },
      { id: "person", type: "handoff", config: { message: "Look at it" }, position: at },
    ],
    edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
    defaults,
  });

  it("gives the export back as imported, and refuses a default with the problem's code", async () => {
    const f = await fixture();
    const imported = await f.handle("/workflows/import", JSON.stringify(document({ any: { failure: "person" } })));
    expect(imported.status).toBe(201);
    const { id } = (await imported.json()) as { id: string };
    const exported = (await (await f.get(`/workflows/${id}/export`)).json()) as Record<string, unknown>;
    expect(exported.defaults).toEqual({ any: { failure: "person" } });
    expect((await f.handle("/workflows/import", JSON.stringify(exported))).status).toBe(201);

    expect((await f.handle("/workflows/import", JSON.stringify(document({ any: { failure: "start" } })))).status).toBe(400);
    let refused: unknown;
    try {
      await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, document({ kinds: { delay: { waiting: "person" } } }));
    } catch (error: unknown) {
      refused = error;
    }
    expect(refused).toMatchObject({ code: "WORKFLOW_INVALID" });
    expect(((refused as AppException).details as { issues: Array<{ code: string; path: string }> }).issues.map(({ code, path }) => [code, path])).toEqual([
      ["DEFAULT_UNKNOWN_BRANCH", 'defaults.kinds["delay"].waiting'],
      ["ORPHAN", "nodes[2]"],
    ]);
  });
});

describe("[TC-PDFLOW-130] a repeat group is saved, exported and imported with its steps, and checked when saved", () => {
  const document = (extra: { nodes?: Record<string, unknown>[]; edges?: Record<string, unknown>[] } = {}): Record<string, unknown> => ({
    schema: WORKFLOW_SCHEMA,
    name: "Repeat",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "review", type: "repeat", config: { max: 3 }, position: at },
      { id: "check", type: "approval", group: "review", config: { title: "Good?", options: [{ id: "ok", label: "OK" }, { id: "again", label: "Again" }] }, position: at },
      { id: "person", type: "handoff", config: { message: "Look at it" }, position: at },
      ...(extra.nodes ?? []),
    ],
    edges: [
      { id: "e1", from: "start", to: "review", when: "success" },
      { id: "e2", from: "check", to: "review", when: "again" },
      { id: "e3", from: "review", to: "person", when: "exhausted" },
      ...(extra.edges ?? []),
    ],
  });

  it("gives the export back as imported, and refuses each limit with its own code", async () => {
    const f = await fixture();
    const imported = await f.handle("/workflows/import", JSON.stringify(document()));
    expect(imported.status).toBe(201);
    const { id } = (await imported.json()) as { id: string };
    const exported = (await (await f.get(`/workflows/${id}/export`)).json()) as { nodes: Array<Record<string, unknown>>; edges: unknown[] };
    expect(exported.nodes.find((node) => node.id === "check")).toMatchObject({ group: "review" });
    expect(exported.nodes.find((node) => node.id === "review")).toMatchObject({ type: "repeat", config: { max: 3 } });
    expect((await f.handle("/workflows/import", JSON.stringify(exported))).status).toBe(201);

    const refusal = async (raw: Record<string, unknown>): Promise<string[]> => {
      try {
        await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, raw);
      } catch (error: unknown) {
        return ((error as AppException).details as { issues: Array<{ code: string }> }).issues.map(({ code }) => code);
      }
      return [];
    };
    expect(await refusal(document({ edges: [{ id: "x1", from: "check", to: "person", when: "ok" }] }))).toContain("REPEAT_CROSSES_BORDER");
    expect(await refusal(document({ nodes: [{ id: "inner", type: "repeat", group: "review", config: { max: 2 }, position: at }] }))).toContain("REPEAT_NESTED");
    expect(await refusal(document({ nodes: [{ id: "tidy", type: "cleanup.start", config: {}, position: at }, { id: "loop", type: "repeat", config: { max: 2 }, position: at }, { id: "say", type: "notify", group: "loop", config: { title: "x" }, position: at }], edges: [{ id: "x1", from: "tidy", to: "loop", when: "success" }] }))).toContain("REPEAT_IN_CLEANUP");
    const tooMany = document();
    ((tooMany.nodes as Array<Record<string, unknown>>)[1] as { config: unknown }).config = { max: 11 };
    expect(await refusal(tooMany)).toContain("FIELD_INVALID");
  });
});

describe("[TC-PDFLOW-195] an agent.task is saved, exported and imported with its outcomes, and checked when saved", () => {
  const task = (config: Record<string, unknown> = {}): Record<string, unknown> => ({
    schema: WORKFLOW_SCHEMA,
    name: "Task",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "pick", type: "session.pick", config: { want: "idle" }, position: at },
      {
        id: "work",
        type: "agent.task",
        config: {
          text: "Fix it. Write DONE, BLOCKED or REVIEW on the first line of {{ task.resultPath }}",
          result: "line",
          outcomes: [{ name: "done", pattern: "^DONE\\b" }, { name: "blocked", pattern: "^BLOCKED\\b" }],
          nudges: 2,
          nudge: "Write {{ task.resultPath }} now",
          keepText: true,
          ...config,
        },
        timeoutMs: 1_800_000,
        position: at,
      },
      { id: "person", type: "handoff", config: { message: "Look at it" }, position: at },
    ],
    edges: [
      { id: "e1", from: "start", to: "pick", when: "success" },
      { id: "e2", from: "pick", to: "work", when: "success" },
      { id: "e3", from: "work", to: "person", when: "blocked" },
      { id: "e4", from: "work", to: "person", when: "no-result" },
    ],
  });

  it("gives the export back as imported, and refuses an unsafe pattern and a reserved folder", async () => {
    const f = await fixture();
    const imported = await f.handle("/workflows/import", JSON.stringify(task()));
    expect(imported.status).toBe(201);
    const { id } = (await imported.json()) as { id: string };
    const exported = (await (await f.get(`/workflows/${id}/export`)).json()) as { nodes: Array<Record<string, unknown>> };
    expect(exported.nodes.find((node) => node.id === "work")).toEqual((task().nodes as Array<Record<string, unknown>>)[2]);
    expect((await f.handle("/workflows/import", JSON.stringify(exported))).status).toBe(201);

    expect((await f.handle("/workflows/import", JSON.stringify(task({ outcomes: [{ name: "done", pattern: "(a+)+$" }] })))).status).toBe(400);
    const refusal = async (raw: Record<string, unknown>): Promise<string[]> => {
      try {
        await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, raw);
      } catch (error: unknown) {
        return ((error as AppException).details as { issues: Array<{ code: string }> }).issues.map(({ code }) => code);
      }
      return [];
    };
    expect(await refusal(task({ outcomes: [{ name: "done", pattern: "(a+)+$" }, { name: "blocked", pattern: "^BLOCKED" }] }))).toEqual(["TASK_PATTERN_INVALID"]);
    expect(await refusal(task({ folder: ".local/state/pdmux" }))).toEqual(["TASK_FOLDER_INVALID"]);
  });
});

describe("[TC-PDFLOW-300] the server places a workflow built from the newer kinds, and no two cards touch", () => {
  it("places a task, a session check, the claim steps, a repeat group, a timed approval, a hand-over and a clean-up", async () => {
    const f = await fixture();
    const definition = {
      schema: WORKFLOW_SCHEMA,
      name: "Every newer kind",
      inputs: [],
      layout: "auto",
      nodes: [
        { id: "start", type: "trigger.manual", config: {} },
        { id: "pick", type: "session.pick", config: { want: "idle" } },
        { id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "{{ subject.key }}", stage: "implement" } },
        { id: "work", type: "repeat", config: { max: 3 } },
        { id: "task", type: "agent.task", group: "work", config: { text: "Fix it. Write DONE or BLOCKED on the first line of {{ task.resultPath }}", result: "line", outcomes: [{ name: "done", pattern: "^DONE\\b" }, { name: "blocked", pattern: "^BLOCKED\\b" }] } },
        { id: "check", type: "session.check", group: "work", config: { rules: [{ id: "clean", kind: "git", test: "clean" }] } },
        { id: "look", type: "claim.check", config: { repo: "acme/app", paths: ["src/**"] } },
        { id: "ship", type: "approval", config: { title: "Push?", options: [{ id: "push", label: "Push" }, { id: "hold", label: "Hold" }], timeLimitMinutes: 60 } },
        { id: "drop", type: "claim.release", config: {} },
        { id: "person", type: "handoff", config: { message: "Over to you" } },
        { id: "clean", type: "cleanup.start", config: {} },
        { id: "after", type: "claim.check", config: { session: "pick" } },
        { id: "said", type: "notify", config: { title: "Cleaned up" } },
      ],
      edges: [
        { id: "e1", from: "start", to: "pick", when: "success" },
        { id: "e2", from: "pick", to: "claim", when: "success" },
        { id: "e3", from: "claim", to: "work", when: "clear" },
        { id: "e4", from: "claim", to: "person", when: "overlap" },
        { id: "e5", from: "task", to: "check", when: "done" },
        { id: "e6", from: "check", to: "work", when: "fail" },
        { id: "e7", from: "work", to: "look", when: "done" },
        { id: "e8", from: "work", to: "person", when: "exhausted" },
        { id: "e9", from: "look", to: "ship", when: "clear" },
        { id: "e10", from: "look", to: "person", when: "overlap" },
        { id: "e11", from: "ship", to: "drop", when: "push" },
        { id: "e12", from: "ship", to: "person", when: "hold" },
        { id: "c1", from: "clean", to: "after", when: "success" },
        { id: "c2", from: "after", to: "said", when: "success" },
      ],
    };
    const created = await f.handle("/workflows", JSON.stringify({ definition }));
    expect(created.status, await created.clone().text()).toBe(201);
    const stored = ((await created.json()) as { definition: WorkflowDefinition }).definition;
    expect(stored.nodes.every((node) => Number.isFinite(node.position?.x) && Number.isFinite(node.position?.y))).toBe(true);
    // No two boxes touch, in any graph: a card inside the repeat group is only inside its own frame.
    const boxes = boxesOf(stored);
    const touching: string[] = [];
    for (const a of stored.nodes) {
      for (const b of stored.nodes) {
        if (a.id >= b.id || a.group === b.id || b.group === a.id) continue;
        const [x, y] = [boxes.get(a.id)!, boxes.get(b.id)!];
        if (x.x <= y.x + y.width && y.x <= x.x + x.width && x.y <= y.y + y.height && y.y <= x.y + x.height) touching.push(`${a.id}/${b.id}`);
      }
    }
    expect(touching).toEqual([]);
    const frame = boxes.get("work")!;
    for (const id of ["task", "check"]) {
      const card = boxes.get(id)!;
      expect(card.x >= frame.x && card.y >= frame.y && card.x + card.width <= frame.x + frame.width && card.y + card.height <= frame.y + frame.height, `${id} is outside its frame`).toBe(true);
    }
    expect(Object.fromEntries(stored.nodes.map((node) => [node.id, node.position]))).toEqual(Object.fromEntries(layoutPositions(stored)));
  });
});

describe("[TC-PDFLOW-282] a definition without positions is placed by every path that stores one", () => {
  const owner = { id: "owner", name: "Owner", canManage: true };
  /** start -> pick -> release, no position anywhere; `layout` as given. */
  const bare = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    schema: WORKFLOW_SCHEMA,
    name,
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {} },
      { id: "pick", type: "session.pick", config: { want: "shell" } },
      { id: "release", type: "lease.release", config: {} },
    ],
    edges: [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "release", when: "success" }],
    ...extra,
  });
  const positions = (definition: { nodes: Array<{ position: { x: number; y: number } }> }): string[] => definition.nodes.map((node) => `${node.position.x},${node.position.y}`);
  /** A stored definition always has a position on every node, and the cards do not share a place. */
  const placed = (definition: WorkflowDefinition): void => {
    expect(definition.nodes.every((node) => Number.isFinite(node.position?.x) && Number.isFinite(node.position?.y))).toBe(true);
    expect(new Set(positions(definition)).size).toBe(definition.nodes.length);
  };

  it("create (POST /workflows) and import place them and keep layout auto through the export", async () => {
    const f = await fixture();
    const created = await f.handle("/workflows", JSON.stringify({ definition: bare("Created", { layout: "auto" }) }));
    expect(created.status).toBe(201);
    const { id, definition } = (await created.json()) as { id: string; definition: WorkflowDefinition };
    placed(definition);
    expect(definition.layout).toBe("auto");
    const exported = (await (await f.get(`/workflows/${id}/export`)).json()) as WorkflowDefinition;
    expect(exported.layout).toBe("auto");
    placed(exported);
    // Export then import: the same placement again.
    const again = (await (await f.handle("/workflows/import", JSON.stringify(exported))).json()) as { definition: WorkflowDefinition };
    expect(positions(again.definition)).toEqual(positions(exported));

    const imported = await f.handle("/workflows/import", JSON.stringify(bare("Imported")));
    expect(imported.status).toBe(201);
    const plain = ((await imported.json()) as { definition: WorkflowDefinition }).definition;
    placed(plain);
    expect("layout" in plain).toBe(false);
  });

  it("update (PUT) places a version saved without positions, and refuses some positions and not others", async () => {
    const f = await fixture();
    const { id } = (await (await f.handle("/workflows", JSON.stringify({ definition: bare("First") }))).json()) as { id: string };
    const updated = await f.put(`/workflows/${id}`, JSON.stringify({ definition: bare("Second", { layout: "auto" }) }));
    expect(updated.status).toBe(200);
    placed(((await updated.json()) as { definition: WorkflowDefinition }).definition);

    const mixed = bare("Mixed");
    (mixed.nodes as Array<Record<string, unknown>>)[0]!.position = at;
    const refused = await f.put(`/workflows/${id}`, JSON.stringify({ definition: mixed }));
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain("WORKFLOW_INVALID");
    expect((await f.handle("/workflows", JSON.stringify({ definition: mixed }))).status).toBe(400);
    expect((await f.handle("/workflows/import", JSON.stringify(mixed))).status).toBe(400);
  });

  it("the MCP create and update tools place them, and refuse the mixed one with its issues", async () => {
    const f = await fixture();
    const gateway = new ApiFleetGateway(
      { keyId: "tok-1", userId: "owner", organizationId: ORG, tier: "admin", effectiveTier: "admin", keyName: "laptop", canApprove: true, credential: "mcp-token" },
      { hosts: {} as never, hostServices: {} as never, metrics: {} as never, git: {} as never, enrollments: {} as never, exec: {} as never, updates: {} as never, origin: "https://pdmux.example.test", scopeLabel: "my fleet", audit: () => undefined,
        workflows: { service: f.service, enabled: async () => true, programs: { catalog: async () => [] } as never, connections: { list: async () => [] } as never, nameOf: async () => "Owner" } },
    );
    const created = (await gateway.workflowCreate({ definition: bare("Over MCP") })) as { workflow: { id: string; definition: WorkflowDefinition } };
    placed(created.workflow.definition);
    const updated = (await gateway.workflowUpdate(created.workflow.id, { definition: bare("Over MCP again", { layout: "auto" }) })) as { workflow: { definition: WorkflowDefinition } };
    placed(updated.workflow.definition);
    expect(updated.workflow.definition.layout).toBe("auto");
    const mixed = bare("Mixed");
    (mixed.nodes as Array<Record<string, unknown>>)[2]!.position = at;
    await expect(gateway.workflowCreate({ definition: mixed })).rejects.toMatchObject({ code: "WORKFLOW_INVALID" });
    await expect(gateway.workflowUpdate(created.workflow.id, { definition: mixed })).rejects.toMatchObject({ code: "WORKFLOW_INVALID" });
  });

  it("run edit places the run's definition again when it is arranged automatically", async () => {
    const f = await fixture();
    const created = await f.service.create(ORG, owner, bare("Run edit", { layout: "auto" }));
    const result = applyRunEdit(created.definition, { action: "insert", nodeId: "pick", position: "after", node: { type: "notify", config: { title: "Hi" } } }, new Set());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    placed(result.definition);
    expect(result.definition.nodes.length).toBe(4);
    // The cards the tidy-up rule stands, not a card pushed down by a fixed shift.
    const rule = layoutPositions(result.definition);
    expect(positions(result.definition)).toEqual(result.definition.nodes.map((node) => `${rule.get(node.id)!.x},${rule.get(node.id)!.y}`));
  });
});

describe("[TC-PDAUTO-085] a session step's transcript path is a host path, read at the operate tier and above", () => {
  it("gives the run's page the path for an administrator and a write key, the conversation id alone for a member, and no output to a read key", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, {
      schema: WORKFLOW_SCHEMA,
      name: "Talks to a CLI",
      inputs: [],
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
      edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
    });
    expect((await f.handle(`/workflows/${workflow.id}/runs`, "{}")).status).toBe(202);
    const [run] = await f.db.getRepository(WorkflowRun).find();
    const transcriptPath = "/home/dev/.claude/projects/-work/3f1c 🦀.jsonl";
    await f.db.getRepository(WorkflowStep).insert({
      id: crypto.randomUUID(), runId: run?.id ?? "", organizationId: ORG, nodeId: "ask", nodeType: "agent.start", status: "succeeded", attempt: 1, wakes: 0,
      branch: "success", output: { sessionKey: "$1", conversationId: "3f1c", transcriptPath }, code: null, message: null, hostId: null,
    });
    const admin = f.state.session;
    const readerOf = (session: Record<string, unknown>) => async () => {
      f.state.session = session;
      const response = await f.get(`/workflows/runs/${run?.id}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { run: { steps: Array<{ nodeId: string; output: Record<string, unknown> | null }> } };
      return body.run.steps.find((step) => step.nodeId === "ask")?.output;
    };
    const member = { user: { id: "member", name: "Member", role: "user" }, session: { activeOrganizationId: ORG } };
    const key = (tier: string) => ({ ...admin, apiKey: { keyId: "k1", name: "ci", userId: "owner", tier, scopes: [], organizationId: ORG } });
    expect(await readerOf(admin)()).toEqual({ sessionKey: "$1", conversationId: "3f1c", transcriptPath });
    expect(await readerOf(key("write"))()).toEqual({ sessionKey: "$1", conversationId: "3f1c", transcriptPath });
    expect(await readerOf(member)()).toEqual({ sessionKey: "$1", conversationId: "3f1c" });
    // A read key gets a run's status, not a step's output (runForReadKey): not even the conversation id.
    expect(await readerOf(key("read"))()).toBeNull();
    // Kept whole where it is stored: only what a reader is given loses it.
    const [stored] = await f.db.getRepository(WorkflowStep).find({ where: { nodeId: "ask" } });
    expect(stored?.output).toMatchObject({ transcriptPath });
  });
  it("leaves it out of an answer that holds the run, as a retry, a skip or an edit gives it", () => {
    const transcriptPath = "/home/dev/.claude/projects/-work/3f1c 🦀.jsonl";
    const step = { id: "s1", nodeId: "ask", output: { sessionKey: "$1", conversationId: "3f1c", transcriptPath } };
    const run = { id: "r1", steps: [step, { id: "s2", nodeId: "later", output: null }] } as unknown as RunDetail;
    const answer = { run, nodeId: "ask", outcome: "retried" };
    // Read as unknown: the expected run is a partial one, and `toEqual` is typed by what it is given.
    expect(runForReader(answer, false) as unknown).toEqual({ ...answer, run: { ...run, steps: [{ ...step, output: { sessionKey: "$1", conversationId: "3f1c" } }, run.steps[1]] } });
    expect(runForReader(answer, true)).toBe(answer);
    expect(step.output.transcriptPath).toBe(transcriptPath);
  });
});

describe("[TC-PDAUTO-087] every answer that holds a run leaves the transcript path out below the operate tier", () => {
  it("as a pause, a resume, an edit, a clean-up stop, a retry and a skip give the run back to the member who owns it", async () => {
    const f = await fixture();
    const workflow = await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, {
      schema: WORKFLOW_SCHEMA,
      name: "Talks to a CLI",
      inputs: [],
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
      edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
    });
    expect((await f.handle(`/workflows/${workflow.id}/runs`, "{}")).status).toBe(202);
    const runs = f.db.getRepository(WorkflowRun);
    const [run] = await runs.find();
    // The member's own run: they may change it, and read below the operate tier.
    await runs.update({ id: run?.id ?? "" }, { ownerId: "member", cleanupStatus: "running" });
    const transcriptPath = "/home/dev/.claude/projects/-work/3f1c 🦀.jsonl";
    const stepId = crypto.randomUUID();
    await f.db.getRepository(WorkflowStep).insert({
      id: stepId, runId: run?.id ?? "", organizationId: ORG, nodeId: "ask", nodeType: "agent.start", status: "failed", attempt: 1, wakes: 0,
      branch: "failure", output: { sessionKey: "$1", conversationId: "3f1c", transcriptPath }, code: "EXIT_CODE", message: null, hostId: null,
    });
    const answers: Array<[string, string, string]> = [
      ["pause", `/workflows/runs/${run?.id}/pause`, JSON.stringify({ revision: 0 })],
      ["resume", `/workflows/runs/${run?.id}/resume`, JSON.stringify({ revision: 0 })],
      ["edit", `/workflows/runs/${run?.id}/edits`, JSON.stringify({ revision: 0, action: "delete", nodeId: "later" })],
      ["clean-up stop", `/workflows/runs/${run?.id}/cleanup/stop`, ""],
      ["retry", `/workflows/runs/${run?.id}/steps/${stepId}/retry`, JSON.stringify({ revision: 0 })],
      ["skip", `/workflows/runs/${run?.id}/steps/${stepId}/skip`, JSON.stringify({ revision: 0 })],
    ];
    const outputOf = async (path: string, body: string) => {
      const response = await f.handle(path, body);
      const answer = (await response.json()) as { run: { steps: Array<{ nodeId: string; output: Record<string, unknown> | null }> } };
      return { status: response.status, output: answer.run?.steps.find((step) => step.nodeId === "ask")?.output };
    };
    const admin = f.state.session;
    const member = { user: { id: "member", name: "Member", role: "user" }, session: { activeOrganizationId: ORG } };
    for (const [name, path, body] of answers) {
      f.state.session = member;
      await runs.update({ id: run?.id ?? "" }, { cleanupStatus: "running" });
      expect([name, await outputOf(path, body)]).toEqual([name, { status: 200, output: { sessionKey: "$1", conversationId: "3f1c" } }]);
      // The same answer keeps it for an administrator: the path was there to leave out.
      f.state.session = admin;
      await runs.update({ id: run?.id ?? "" }, { cleanupStatus: "running" });
      expect([name, await outputOf(path, body)]).toEqual([name, { status: 200, output: { sessionKey: "$1", conversationId: "3f1c", transcriptPath } }]);
    }
  });
});

const SCREEN = ["$ cat ~/.ssh/config", "Host prod  HostName 10.9.8.7", "TOKEN-IN-THE-SCREEN"];

/** A finished run whose step holds what a screen step captured from a host, and whose trigger carried a body. */
async function runWithScreen(f: Fixture): Promise<string> {
  const workflow = await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, {
    schema: WORKFLOW_SCHEMA, name: "Look", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
    edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
  });
  const runs = f.db.getRepository(WorkflowRun);
  const steps = f.db.getRepository(WorkflowStep);
  const version = await f.db.getRepository(WorkflowVersion).findOneOrFail({ where: { workflowId: workflow.id } });
  const id = crypto.randomUUID();
  await runs.insert({
    id, organizationId: ORG, workflowId: workflow.id, versionId: version.id, version: version.version, ownerId: "owner", ownerName: "Owner",
    ownerTier: null, trigger: "manual", deliveryId: null, status: "failed", revision: 1, inputs: { repo: "secret-repo-name" }, triggerData: null,
    code: "STEP_FAILED", message: "The step failed", startedById: null, startedByName: null, startedAt: new Date(), finishedAt: new Date(), dryRun: false,
  });
  const base = { runId: id, organizationId: ORG, attempt: 1, wakes: 0, wakeKey: null, wakeAt: null, dispatchId: null, hostId: null, wakeKind: null, deadlineAt: null,
    decision: null, carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: new Date() };
  await steps.insert({ ...base, id: crypto.randomUUID(), nodeId: "start", nodeType: "trigger.manual", status: "succeeded", branch: "success", output: { body: "TRIGGER-BODY" }, code: null, message: null });
  await steps.insert({ ...base, id: crypto.randomUUID(), nodeId: "later", nodeType: "host.screen", status: "failed", branch: "failure", output: { lines: SCREEN }, code: "NO_MATCH", message: "The pattern was not found" });
  return id;
}

function mcpOf(f: Fixture, tier: "read" | "admin", key: { keyId: string; keyName: string; canApprove: boolean } = { keyId: "tok-1", keyName: "laptop", canApprove: false }): ApiFleetGateway {
  return new ApiFleetGateway(
    { userId: "owner", organizationId: ORG, tier, effectiveTier: tier, credential: "api-key", ...key },
    { hosts: {} as never, hostServices: {} as never, metrics: {} as never, git: {} as never, enrollments: {} as never, exec: {} as never, updates: {} as never, origin: "https://pdmux.example.test", scopeLabel: "my fleet", audit: () => undefined,
      workflows: { service: f.service, enabled: async () => true, programs: { catalog: async () => [] } as never, connections: { list: async () => [] } as never, nameOf: async () => "Owner" } },
  );
}

function asKey(f: Fixture, tier: "read" | "write"): void {
  f.state.session = { ...f.state.session, apiKey: { keyId: "key-1", name: "ci", userId: "owner", tier, scopes: [], organizationId: ORG } };
}

describe("[TC-PDFLOW-550] a read key gets a run's status and nothing a host or an outside caller wrote into it", () => {
  it("the run route: a write key and a person see each step's captured lines; a read key sees state, branch, failure code and sentence only", async () => {
    const f = await fixture();
    const id = await runWithScreen(f);
    const body = async (): Promise<{ run: { inputs: Record<string, unknown>; status: string; message: string; steps: Array<{ nodeId: string; status: string; branch: string | null; code: string | null; message: string | null; output: unknown }> } }> =>
      (await f.get(`/workflows/runs/${id}`)).json() as never;

    // Before: what the route hands a person and a write key (and what a read key got before this change).
    const person = await body();
    expect(JSON.stringify(person)).toContain("TOKEN-IN-THE-SCREEN");
    expect(JSON.stringify(person)).toContain("TRIGGER-BODY");
    asKey(f, "write");
    expect(JSON.stringify(await body())).toContain("TOKEN-IN-THE-SCREEN");

    asKey(f, "read");
    const read = await body();
    const text = JSON.stringify(read);
    for (const secret of ["TOKEN-IN-THE-SCREEN", "10.9.8.7", "TRIGGER-BODY", "secret-repo-name"]) expect(text).not.toContain(secret);
    expect(read.run.status).toBe("failed");
    expect(read.run.message).toBe("The step failed");
    expect(read.run.inputs).toEqual({});
    expect([...read.run.steps].sort((a, b) => a.nodeId.localeCompare(b.nodeId)).map((step) => ({ nodeId: step.nodeId, status: step.status, branch: step.branch, code: step.code, message: step.message, output: step.output }))).toEqual([
      { nodeId: "later", status: "failed", branch: "failure", code: "NO_MATCH", message: "The pattern was not found", output: null },
      { nodeId: "start", status: "succeeded", branch: "success", code: null, message: null, output: null },
    ]);
  });

  it("the runs list holds none of it for any tier", async () => {
    const f = await fixture();
    await runWithScreen(f);
    asKey(f, "read");
    const listed = JSON.stringify(await (await f.get("/workflows/runs")).json());
    expect(listed).toContain("STEP_FAILED");
    for (const secret of ["TOKEN-IN-THE-SCREEN", "TRIGGER-BODY", "secret-repo-name"]) expect(listed).not.toContain(secret);
  });
});

describe("[TC-PDFLOW-551] the MCP run tools give a read credential the same status and no more", () => {
  it("workflow_run_get hides outputs and inputs at the read tier and shows them at admin", async () => {
    const f = await fixture();
    const id = await runWithScreen(f);
    expect(JSON.stringify(await mcpOf(f, "admin").workflowRunGet(id))).toContain("TOKEN-IN-THE-SCREEN");
    const read = JSON.stringify(await mcpOf(f, "read").workflowRunGet(id));
    for (const secret of ["TOKEN-IN-THE-SCREEN", "TRIGGER-BODY", "secret-repo-name"]) expect(read).not.toContain(secret);
    expect(read).toContain("NO_MATCH");
    const listed = JSON.stringify(await mcpOf(f, "read").workflowRunsList({}));
    expect(listed).toContain("STEP_FAILED");
    expect(listed).not.toContain("TOKEN-IN-THE-SCREEN");
  });
});

describe("[TC-PDFLOW-552] a person below the read tier is not narrowed: only a read key is", () => {
  it("a person and a write key keep the whole run", async () => {
    const f = await fixture();
    const id = await runWithScreen(f);
    const person = await (await f.get(`/workflows/runs/${id}`)).json() as { run: { inputs: Record<string, unknown>; steps: Array<{ output: unknown }> } };
    expect(person.run.inputs).toEqual({ repo: "secret-repo-name" });
    expect(person.run.steps.every((step) => step.output !== null)).toBe(true);
  });
});

describe("[TC-PDFLOW-592] a read key sees an approval's workflow and step names, not a title built from a step's output", () => {
  it("the title is rendered from a host's output: the read tier gets the step's name in its place, on the REST list and the MCP tool", async () => {
    const f = await fixture();
    const id = await runWithScreen(f);
    await f.db.getRepository(WorkflowStep).insert({
      id: crypto.randomUUID(), runId: id, organizationId: ORG, nodeId: "gate", nodeType: "approval", status: "waiting", attempt: 1, wakes: 0, branch: null,
      output: { title: "Ship TITLE-HOST-CANARY?", message: "m", options: [{ id: "yes", label: "Yes" }], localized: { de: { title: "Freigeben TITLE-HOST-CANARY?" } } },
      code: null, message: null, hostId: null, wakeKind: "approval", wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null,
      carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: null,
    });
    const listed = async (): Promise<string> => JSON.stringify(await (await f.get("/workflows/approvals")).json());
    expect(await listed()).toContain("TITLE-HOST-CANARY");
    asKey(f, "write");
    expect(await listed()).toContain("TITLE-HOST-CANARY");
    asKey(f, "read");
    const read = await listed();
    expect(read).not.toContain("TITLE-HOST-CANARY");
    expect(read).toContain('"title":"gate"');
    expect(read).toContain('"workflowName":"Look"');
    expect(JSON.stringify(await mcpOf(f, "admin").workflowApprovals())).toContain("TITLE-HOST-CANARY");
    const viaMcp = JSON.stringify(await mcpOf(f, "read").workflowApprovals());
    expect(viaMcp).not.toContain("TITLE-HOST-CANARY");
    expect(viaMcp).toContain("gate");
  });
});

describe("[TC-PDFLOW-570] a read key sees what an approval is about but not its rendered message", () => {
  it("the REST list and the MCP tool: a person and an admin credential get the message, a read key does not", async () => {
    const f = await fixture();
    const id = await runWithScreen(f);
    await f.db.getRepository(WorkflowStep).insert({
      id: crypto.randomUUID(), runId: id, organizationId: ORG, nodeId: "ask", nodeType: "approval", status: "waiting", attempt: 1, wakes: 0, branch: null,
      output: { title: "Ship it?", message: "MESSAGE-FROM-HOST: " + SCREEN[2], options: [{ id: "yes", label: "Yes" }], localized: { de: { title: "Freigeben?", message: "DE-MESSAGE-FROM-HOST" } } },
      code: null, message: null, hostId: null, wakeKind: "approval", wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null,
      carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: null,
    });
    const listed = async (): Promise<string> => JSON.stringify(await (await f.get("/workflows/approvals")).json());
    // Before: the list a person (and a write key) gets carries the message.
    expect(await listed()).toContain("MESSAGE-FROM-HOST");
    asKey(f, "write");
    expect(await listed()).toContain("MESSAGE-FROM-HOST");
    asKey(f, "read");
    const read = await listed();
    expect(read).not.toContain("MESSAGE-FROM-HOST");
    expect(read).toContain("\"label\":\"Yes\"");
    expect(read).not.toContain("DE-MESSAGE");
    // The MCP tool: the same split by tier.
    expect(JSON.stringify(await mcpOf(f, "admin").workflowApprovals())).toContain("MESSAGE-FROM-HOST");
    const viaMcp = JSON.stringify(await mcpOf(f, "read").workflowApprovals());
    expect(viaMcp).not.toContain("MESSAGE-FROM-HOST");
  });
});

describe("[TC-PDFLOW-633] an answer by a member the approval names is audited as theirs", () => {
  it("records who answered and that they were named, and an owner's answer without it", async () => {
    const f = await fixture();
    const reviewer = { user: { id: "reviewer", name: "Reviewer", role: "user" }, session: { activeOrganizationId: ORG } };
    // The service says whether the approval named them (TC-PDFLOW-633 in the engine's spec); the route keeps it in the row.
    f.service.decide = async (_organizationId, stepId, actor, option) => ({ stepId, option, runId: "run-1", ...(actor.id === "reviewer" ? { namedApprover: true as const } : {}) });
    f.state.session = reviewer;
    expect((await f.handle("/workflows/approvals/step-1", JSON.stringify({ option: "go" }))).status).toBe(200);
    expect(f.audited.at(-1)).toEqual({ action: "workflow.approval.decide", target: { type: "workflow-run", id: "run-1", metadata: { stepId: "step-1", option: "go", namedApprover: true } } });
    expect(f.auditedBy.at(-1)).toBe(reviewer);
    f.state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } };
    expect((await f.handle("/workflows/approvals/step-2", JSON.stringify({ option: "go" }))).status).toBe(200);
    expect(f.audited.at(-1)).toEqual({ action: "workflow.approval.decide", target: { type: "workflow-run", id: "run-1", metadata: { stepId: "step-2", option: "go" } } });
  });

  it("refuses a key importing a workflow that names who may answer, and lets a person", async () => {
    const f = await fixture();
    const document = (approvers: string[]): Record<string, unknown> => ({
      schema: WORKFLOW_SCHEMA,
      name: "Imported",
      inputs: [],
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }], approvers }, position: at }],
      edges: [{ id: "e1", from: "start", to: "ask", when: "success" }],
    });
    // The session a personal API key gets, as the auth layer builds it (`AuthService`): its record and the key.
    const identity = { keyId: "key-1", name: "ci", userId: "owner", tier: "write" as const, scopes: [], organizationId: ORG };
    const person = f.state.session;
    f.state.session = { ...person, session: apiKeySessionRecord(identity, new Date(Date.now() + 60_000)), apiKey: identity };
    const key = await f.handle("/workflows/import", JSON.stringify(document(["reviewer"])));
    expect([key.status, await key.json()]).toEqual([403, { error: { code: "APPROVAL_NEEDS_PERSON" } }]);
    f.state.session = person;
    expect((await f.handle("/workflows/import", JSON.stringify(document(["reviewer"])))).status).toBe(201);
    // A person names only members.
    const stranger = await f.handle("/workflows/import", JSON.stringify(document(["stranger"])));
    expect([stranger.status, await stranger.json()]).toEqual([400, { error: { code: "APPROVER_NOT_MEMBER" } }]);
  });
});

describe("[TC-PDFLOW-624] the workflow list takes a period over REST and MCP and refuses any other with a sentence", () => {
  it("answers each period with its own days, the default 7, and 400 or an error with the sentence for the rest", async () => {
    const f = await fixture();
    const created = await f.handle("/workflows", JSON.stringify({ definition: { schema: WORKFLOW_SCHEMA, name: "Counted", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {} }, { id: "pick", type: "session.pick", config: { want: "shell" } }], edges: [{ id: "e1", from: "start", to: "pick", when: "success" }] } }));
    expect(created.status).toBe(201);
    const days = async (query: string): Promise<number | undefined> => ((await (await f.get(`/workflows${query}`)).json()) as { workflows: Array<{ outcomes: { days: number } }> }).workflows[0]?.outcomes.days;
    expect(await days("")).toBe(7);
    expect(await days("?period=1")).toBe(1);
    expect(await days("?period=30")).toBe(30);
    const refused = await f.get("/workflows?period=14");
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await mcpOf(f, "read").workflowsList(30))).toContain("\"days\":30");
    await expect(mcpOf(f, "read").workflowsList(14)).rejects.toThrow("1, 7 or 30 days");
  });
});

/** A turned-on workflow that asks before it goes on. */
async function asking(f: Fixture): Promise<string> {
  const workflow = await f.service.create(ORG, { id: "owner", name: "Owner", canManage: true }, {
    schema: WORKFLOW_SCHEMA,
    name: "Ask first",
    inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }, { id: "hold", label: "Hold" }] }, position: at }],
    edges: [{ id: "e1", from: "start", to: "ask", when: "success" }],
  });
  return workflow.id;
}

/** The approval a run waits on, as the engine leaves it (the stand-in engine runs no step). */
async function waitingApproval(f: Fixture, runId: string): Promise<string> {
  const id = crypto.randomUUID();
  await f.db.getRepository(WorkflowStep).insert({
    id, runId, organizationId: ORG, nodeId: "ask", nodeType: "approval", status: "waiting", branch: null, code: null, message: null, attempt: 1, wakes: 0, wakeKey: null,
    wakeAt: null, dispatchId: null, hostId: null, wakeKind: "approval", deadlineAt: null, decision: null, carriedFromRunId: null, cleanup: false, pass: 0,
    output: { title: "Ship?", options: [{ id: "go", label: "Ship" }, { id: "hold", label: "Hold" }] }, startedAt: new Date(), finishedAt: null,
  });
  return id;
}

/** The session a personal API key gets on the REST API, as the auth layer builds it (`AuthService`). */
function withKey(f: Fixture, keyId: string, name: string, scopes: string[] = []): void {
  const identity = { keyId, name, userId: "owner", tier: "write" as const, scopes, organizationId: ORG };
  f.state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: apiKeySessionRecord(identity, new Date(Date.now() + 60_000)), apiKey: identity };
}

async function startOverRest(f: Fixture, workflowId: string): Promise<string> {
  const started = await f.handle(`/workflows/${workflowId}/runs`, "{}");
  expect(started.status).toBe(202);
  return ((await started.json()) as { run: { id: string } }).run.id;
}

/** The scopes of a key a server administrator allowed to approve. */
const APPROVER = [WORKFLOW_APPROVE_SCOPE];

const answer = (f: Fixture, stepId: string, option = "go"): Promise<Response> => f.handle(`/workflows/approvals/${stepId}`, JSON.stringify({ option }));

describe("[TC-PDFLOW-672] a key never answers an approval of a run it started over the REST API", () => {
  it("records the key on the run, refuses its answer with an audit row, and takes another key's as given over the API", async () => {
    const f = await fixture();
    const person = f.state.session;
    const workflowId = await asking(f);
    withKey(f, "key-a", "ci runner", APPROVER);
    const runId = await startOverRest(f, workflowId);
    expect((await f.db.getRepository(WorkflowRun).findOneByOrFail({ id: runId })).startedViaKeyId).toBe("key-a");
    const stepId = await waitingApproval(f, runId);

    const own = await answer(f, stepId);
    expect([own.status, await own.json()]).toEqual([403, { error: { code: "APPROVAL_STARTED_BY_THIS_KEY" } }]);
    expect(f.audited.at(-1)).toEqual({ action: "workflow.approval.decide", target: { type: "workflow-step", id: stepId, metadata: { option: "go", refused: "APPROVAL_STARTED_BY_THIS_KEY" } } });
    expect((await f.db.getRepository(WorkflowStep).findOneByOrFail({ id: stepId })).decision).toBeNull();

    withKey(f, "key-b", "reviewer bot", APPROVER);
    expect((await answer(f, stepId)).status).toBe(200);
    expect((await f.db.getRepository(WorkflowStep).findOneByOrFail({ id: stepId })).decision?.via).toEqual({ kind: "api", keyId: "key-b", keyName: "reviewer bot" });
    // Whoever comes later is told which key answered by its name, never by its id.
    f.state.session = person;
    const later = await f.service.decide(ORG, stepId, { id: "owner", name: "Owner", canManage: true, person: true }, "hold").catch((error: unknown) => error);
    expect(later).toMatchObject({ code: "APPROVAL_DECIDED", details: { decision: { via: { kind: "api", keyName: "reviewer bot" } } } });
    expect(JSON.stringify((later as { details: unknown }).details)).not.toContain("key-b");
  });

  it("lets a person answer a run they started on the page, and records no key", async () => {
    const f = await fixture();
    const runId = await startOverRest(f, await asking(f));
    expect((await f.db.getRepository(WorkflowRun).findOneByOrFail({ id: runId })).startedViaKeyId).toBeNull();
    const stepId = await waitingApproval(f, runId);
    expect((await answer(f, stepId)).status).toBe(200);
    expect((await f.db.getRepository(WorkflowStep).findOneByOrFail({ id: stepId })).decision?.via).toBeUndefined();
  });
});

describe("[TC-PDFLOW-673] a key is one key over MCP and the REST API: its own run's approval is refused either way", () => {
  it("refuses over the REST API a run the key started over MCP, and over MCP a run it started over the REST API", async () => {
    const f = await fixture();
    const workflowId = await asking(f);
    // The same key as the MCP endpoint reads it (`podokit-key-identity.ts`), allowed to approve.
    const mcp = mcpOf(f, "admin", { keyId: "key-a", keyName: "ci runner", canApprove: true });

    const viaMcp = (await mcp.workflowRunStart(workflowId, {})).run.id;
    const mcpStep = await waitingApproval(f, viaMcp);
    withKey(f, "key-a", "ci runner", APPROVER);
    const overRest = await answer(f, mcpStep);
    expect([overRest.status, await overRest.json()]).toEqual([403, { error: { code: "APPROVAL_STARTED_BY_THIS_KEY" } }]);

    const viaRest = await startOverRest(f, workflowId);
    const restStep = await waitingApproval(f, viaRest);
    await expect(mcp.workflowApprovalDecide(restStep, "go")).rejects.toMatchObject({ code: "APPROVAL_STARTED_BY_THIS_KEY" });

    // Another key answers both, each recorded with the way it came.
    withKey(f, "key-b", "reviewer bot", APPROVER);
    expect((await answer(f, mcpStep)).status).toBe(200);
    await mcpOf(f, "admin", { keyId: "key-b", keyName: "reviewer bot", canApprove: true }).workflowApprovalDecide(restStep, "go");
    const steps = f.db.getRepository(WorkflowStep);
    expect((await steps.findOneByOrFail({ id: mcpStep })).decision?.via).toEqual({ kind: "api", keyId: "key-b", keyName: "reviewer bot" });
    expect((await steps.findOneByOrFail({ id: restStep })).decision?.via).toEqual({ kind: "mcp", keyId: "key-b", keyName: "reviewer bot" });
  });
});

describe("[TC-PDFLOW-691] a key answers an approval over the REST API only with the approval right", () => {
  it("refuses a key without the scope as MCP does, with an audit row, and takes its answer once it is given", async () => {
    const f = await fixture();
    const runId = await startOverRest(f, await asking(f));
    const stepId = await waitingApproval(f, runId);
    withKey(f, "key-w", "deploy script");
    const refused = await answer(f, stepId);
    expect([refused.status, await refused.json()]).toEqual([403, { error: { code: "APPROVAL_KEY_NOT_ALLOWED" } }]);
    expect(f.audited.at(-1)).toEqual({ action: "workflow.approval.decide", target: { type: "workflow-step", id: stepId, metadata: { option: "go", refused: "APPROVAL_KEY_NOT_ALLOWED" } } });
    expect((await f.db.getRepository(WorkflowStep).findOneByOrFail({ id: stepId })).decision).toBeNull();
    // The same key over MCP hears the same code and the same sentence.
    const overMcp = await mcpOf(f, "admin", { keyId: "key-w", keyName: "deploy script", canApprove: false }).workflowApprovalDecide(stepId, "go").catch((error: unknown) => error);
    expect(overMcp).toMatchObject({ code: "APPROVAL_KEY_NOT_ALLOWED", message: approvalKeyNotAllowed().message });

    withKey(f, "key-w", "deploy script", APPROVER);
    expect((await answer(f, stepId)).status).toBe(200);
  });

  it("stops counting the scope while its person is not a server administrator, and asks nothing of a person signed in", async () => {
    const f = await fixture();
    const person = f.state.session;
    const runId = await startOverRest(f, await asking(f));
    const stepId = await waitingApproval(f, runId);
    f.state.admins.delete("owner");
    withKey(f, "key-w", "deploy script", APPROVER);
    const refused = await answer(f, stepId);
    expect([refused.status, await refused.json()]).toEqual([403, { error: { code: "APPROVAL_KEY_NOT_ALLOWED" } }]);
    // The person is the workflow's owner on the page: the key's rule is not theirs.
    f.state.session = person;
    expect((await answer(f, stepId)).status).toBe(200);
  });
});

describe("[TC-PDFLOW-692] no key skips an approval over the REST API, as over MCP", () => {
  it("refuses a key with or without the approval right, with an audit row, and lets a person skip it", async () => {
    const f = await fixture();
    const person = f.state.session;
    const runId = await startOverRest(f, await asking(f));
    const stepId = await waitingApproval(f, runId);
    // An approval that ran out of time stopped the run: skipping it would let the run on.
    await f.db.getRepository(WorkflowStep).update({ id: stepId }, { status: "failed", wakeKind: null, code: "APPROVAL_TIMED_OUT" });
    const skip = (): Promise<Response> => f.handle(`/workflows/runs/${runId}/steps/${stepId}/skip`, JSON.stringify({ revision: 0 }));
    for (const scopes of [[], APPROVER]) {
      withKey(f, "key-s", "night job", scopes);
      const refused = await skip();
      expect([refused.status, await refused.json()]).toEqual([403, { error: { code: "APPROVAL_NEEDS_PERSON" } }]);
      expect(f.audited.at(-1)).toEqual({ action: "workflow.run.skip", target: { type: "workflow-run", id: runId, metadata: { stepId, refused: "APPROVAL_NEEDS_PERSON" } } });
    }
    const overMcp = await mcpOf(f, "admin", { keyId: "key-s", keyName: "night job", canApprove: true }).workflowStepSkip(runId, stepId, 0).catch((error: unknown) => error);
    expect(overMcp).toMatchObject({ code: "APPROVAL_NEEDS_PERSON", message: approvalSkipNeedsPerson("ask").message });

    f.state.session = person;
    expect((await skip()).status).toBe(200);
  });

  it("still lets a key skip a step that is not an approval", async () => {
    const f = await fixture();
    const runId = await startOverRest(f, await asking(f));
    const stepId = await waitingApproval(f, runId);
    await f.db.getRepository(WorkflowStep).update({ id: stepId }, { nodeId: "start", nodeType: "trigger.manual", status: "failed", wakeKind: null });
    withKey(f, "key-s", "night job");
    expect((await f.handle(`/workflows/runs/${runId}/steps/${stepId}/skip`, JSON.stringify({ revision: 0 }))).status).toBe(200);
  });
});

describe("[TC-PDMCP-172] MCP and the REST API ask one rule for a key's approval right", () => {
  it("gives the same key the same answer at both doors while its person's role changes", async () => {
    const f = await fixture();
    const person = f.state.session;
    const workflowId = await asking(f);
    const key = { keyId: "key-m", name: "both doors", userId: "owner", tier: "write" as const, scopes: APPROVER, organizationId: ORG };
    // The MCP endpoint reads the key as it does in production, against the same administrators.
    const identities = new PodokitKeyIdentities({ ceilingFor: async () => "admin", isServerAdmin: async (userId) => f.state.admins.has(userId) }, async () => key);
    for (const admin of [false, true]) {
      if (admin) f.state.admins.add("owner");
      else f.state.admins.delete("owner");
      const identity = await identities.authenticate(`${API_KEY_PREFIX}key-m`);
      expect(identity?.canApprove).toBe(admin);
      // A run each, started by the person, so neither door meets the key's own run.
      f.state.session = person;
      const mcpStep = await waitingApproval(f, await startOverRest(f, workflowId));
      const restStep = await waitingApproval(f, await startOverRest(f, workflowId));
      const overMcp = await mcpOf(f, "admin", { keyId: "key-m", keyName: "both doors", canApprove: identity?.canApprove === true })
        .workflowApprovalDecide(mcpStep, "go")
        .then(() => "answered", (error: unknown) => (error as { code?: string }).code);
      withKey(f, "key-m", "both doors", APPROVER);
      const overRest = await answer(f, restStep);
      const restOutcome = overRest.status === 200 ? "answered" : ((await overRest.json()) as { error: { code: string } }).error.code;
      expect([overMcp, restOutcome]).toEqual(admin ? ["answered", "answered"] : ["APPROVAL_KEY_NOT_ALLOWED", "APPROVAL_KEY_NOT_ALLOWED"]);
    }
  });
});
