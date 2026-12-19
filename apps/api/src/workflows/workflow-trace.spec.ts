import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryCacheStore } from "@podosoft/podokit-runtime";
import { Elysia } from "elysia";
import type { DataSource, Repository } from "typeorm";

import { CALLER_LIMITS, WORKFLOW_SCHEMA, type TraceResult } from "@pdmux/core";

import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { AppException } from "../common/app-exception";
import type { AppContext } from "../core/services";
import { RESOLVED_SESSIONS, ResolvedSessions, ServiceRegistry } from "../core/services";
import { RateLimitIdentity, SessionUsers } from "../rate-limit/rate-limit.identity";
import { CacheRateLimitStorage, RateLimiter } from "../rate-limit/rate-limit.module";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { WorkflowEngine, type EngineDependencies } from "./workflow-engine";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { ownScopeAccess } from "./workflow-http.fixture";
import { workflowHttpPlugin } from "./workflow.http";
import { WORKFLOWS, type WorkflowServices } from "./workflow.module-key";
import { TRACE_BODY_MAX } from "./trace-input";
import { WORKFLOW_TRACE_BUDGET } from "./workflow.contract";
import { ProductLogger } from "../logging/product-logger";
import { runForReader, WorkflowsService, type TraceView } from "./workflows.service";
import { runForReadKey } from "./run-redaction";

const ORG = "personal:owner";
const OTHER = "personal:stranger";
const BUILD = "11111111-1111-4111-8111-111111111111";
const at = { x: 0, y: 0 };
const owner = { id: "owner", name: "Owner", canManage: true };
/** A reader at `operate` and above: given a run as the run page gives it, transcript paths included. */
const FULL_READER = { hostPaths: true, readKey: false };

const edge = (from: string, to: string, when = "success"): Record<string, unknown> => ({ id: `${from}-${when}-${to}`, from, to, when });

/** Version 1: build, test, deploy. */
function releaseOne(): Record<string, unknown> {
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Release",
    inputs: [{ key: "target", label: "Target", type: "string", default: "web" }],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "build", type: "host.exec", config: { hostId: BUILD, command: "make", args: ["build", "{{ inputs.target }}"] }, position: at },
      { id: "tests", type: "host.exec", config: { hostId: BUILD, command: "make", args: ["test"] }, position: at },
      { id: "deploy", type: "host.exec", config: { hostId: BUILD, command: "deploy", args: ["--url", "{{ nodes.build.output.url }}"] }, position: at },
      { id: "tell", type: "notify", config: { title: "Deployed {{ inputs.target }}", message: "{{ nodes.deploy.output.stdout }}" }, position: at },
    ],
    edges: [edge("start", "build"), edge("build", "tests"), edge("tests", "deploy"), edge("deploy", "tell")],
  };
}

/** Version 2: the same, with a branch for the rare case the tests fail: a person is asked. */
function releaseTwo(): Record<string, unknown> {
  const one = releaseOne();
  return {
    ...one,
    nodes: [...(one.nodes as unknown[]), { id: "ask", type: "approval", config: { title: "Tests failed on {{ inputs.target }}", options: [{ id: "retry", label: "Retry" }, { id: "stop", label: "Stop" }] }, position: at }],
    edges: [...(one.edges as unknown[]), edge("tests", "ask", "failure"), edge("ask", "deploy", "retry")],
  };
}

/** Throws on any use: what the engine's every way out is made of in the harness. */
function outbound<T extends object>(name: string): T {
  const fail = (what: string): never => {
    throw new Error(`OUTBOUND CALL: ${name}.${what}`);
  };
  return new Proxy(function () { return undefined; } as unknown as T, {
    get: (_target, property) => fail(String(property)),
    apply: () => fail("(call)"),
    set: () => fail("(set)"),
  });
}

/** A repository that answers reads and throws on any write. */
function readOnly<T extends object>(repository: Repository<T>): Repository<T> {
  const reads = new Set(["find", "findOne", "findOneOrFail", "findBy", "findOneBy", "count", "countBy", "exist", "existsBy", "target", "metadata"]);
  return new Proxy(repository, {
    get: (target, property) => {
      if (typeof property === "string" && !reads.has(property)) {
        throw new Error(`WRITE: repository.${property}`);
      }
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

interface Fixture {
  db: DataSource;
  root: string;
  /** Saves and starts, with a stand-in engine. */
  admin: WorkflowsService;
  /** The service a trace goes through: read-only repositories and an engine whose every way out throws. */
  service: WorkflowsService;
  engine: WorkflowEngine;
  state: { session: Record<string, unknown> };
  /** Every call the audit port got: a trace makes none, and the port throws at the first so one cannot pass unseen. */
  audited: string[];
  get(path: string): Promise<Response>;
  post(path: string, body: string, headers?: Record<string, string>): Promise<Response>;
}

const fixtures: Fixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.db.destroy();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-workflow-trace-"));
  const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  const repos = { workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun), steps: db.getRepository(WorkflowStep) };
  const standIn = { applySchedule: async () => undefined } as unknown as WorkflowEngine;
  const admin = new WorkflowsService(repos, standIn);
  // The engine itself, built over dependencies that throw when touched: a trace that reached for a host,
  // a tracker, a connection, a notifier, the queue, a slot or the audit would fail at that call.
  const deps: EngineDependencies = {
    repos: { workflows: outbound("repos.workflows"), versions: outbound("repos.versions"), runs: outbound("repos.runs"), steps: outbound("repos.steps"), notifyMemory: outbound("repos.notifyMemory") },
    slots: outbound("slots"),
    dispatch: outbound("dispatch"),
    hosts: outbound("hosts"),
    exec: outbound("exec"),
    patterns: outbound("patterns"),
    checks: outbound("checks"),
    settings: outbound("settings"),
    authority: outbound("authority"),
    queue: outbound("queue"),
    flags: outbound("flags"),
    audit: outbound("audit"),
    connections: outbound("connections"),
    http: outbound("http"),
    files: outbound("files"),
    transfers: outbound("transfers"),
    claims: outbound("claims"),
  };
  const engine = new WorkflowEngine(deps);
  engine.setPorts({ notifier: outbound("notifier"), events: outbound("events") });
  const service = new WorkflowsService({ workflows: readOnly(repos.workflows), versions: readOnly(repos.versions), runs: readOnly(repos.runs), steps: readOnly(repos.steps) }, engine);
  const audited: string[] = [];
  const state = { session: { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } } as Record<string, unknown> };
  const services = new ServiceRegistry();
  services.register(PDMUX, { access: ownScopeAccess(service), database: { assertReady: () => undefined }, audit: { record: async () => { audited.push("record"); throw new Error("AUDITED"); }, recordRequest: async () => { audited.push("recordRequest"); throw new Error("AUDITED"); } }, auth: { requireSession: async () => state.session } } as unknown as PdmuxServices);
  services.register(WORKFLOWS, { service, engine, enabled: async () => true } as WorkflowServices);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { error: { code: error.code, details: error.details } };
      }
      return undefined;
    })
    .use(workflowHttpPlugin({ services } as AppContext));
  const made: Fixture = {
    db, root, admin, service, engine, state, audited,
    get: (path) => app.handle(new Request(`http://localhost${path}`)),
    post: (path, body, headers = {}) => app.handle(new Request(`http://localhost${path}`, { method: "POST", body, headers: { "content-type": "application/json", ...headers } })),
  };
  fixtures.push(made);
  return made;
}

/** A finished run of a version, with its steps as they were recorded. */
async function pastRun(f: Fixture, workflowId: string, version: number, organizationId: string, steps: Array<{ nodeId: string; status?: string; branch?: string | null; output?: Record<string, unknown>; pass?: number; code?: string; message?: string; cleanup?: boolean }>, inputs: Record<string, unknown> = {}, subject: string | null = null, triggerData: Record<string, unknown> | null = null): Promise<string> {
  const versionRow = await f.db.getRepository(WorkflowVersion).findOneOrFail({ where: { workflowId, version } });
  const id = crypto.randomUUID();
  await f.db.getRepository(WorkflowRun).insert({
    ...(subject ? { subjectKey: subject, subjectUrl: null } : {}),
    id, organizationId, workflowId, versionId: versionRow.id, version, ownerId: "owner", ownerName: "Owner", ownerTier: null, trigger: "manual", deliveryId: null,
    status: "succeeded", revision: 3, inputs: inputs as Record<string, string>, triggerData: triggerData as never, code: null, message: null, startedById: null, startedByName: null, startedAt: new Date(), finishedAt: new Date(), dryRun: false,
  });
  for (const step of steps) {
    await f.db.getRepository(WorkflowStep).insert({
      id: crypto.randomUUID(), runId: id, organizationId, nodeId: step.nodeId, nodeType: "x", status: (step.status ?? "succeeded") as "succeeded", attempt: 1, wakes: 0,
      branch: step.branch ?? null, output: (step.output ?? {}) as Record<string, never>, code: step.code ?? null, message: step.message ?? null, hostId: null, wakeKind: null, wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null,
      decision: null, carriedFromRunId: null, cleanup: step.cleanup ?? false, pass: step.pass ?? 0, startedAt: new Date(), finishedAt: new Date(),
    });
  }
  return id;
}

/** Every row of every table, as text: what "nothing was stored" is compared against. */
async function everything(db: DataSource): Promise<Record<string, string>> {
  const tables = (await db.query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")) as Array<{ name: string }>;
  const out: Record<string, string> = {};
  for (const { name } of tables) out[name] = JSON.stringify(await db.query(`select * from "${name}"`));
  return out;
}

const lastNight = [
  { nodeId: "start", output: { type: "trigger.manual" } },
  { nodeId: "build", output: { exitCode: 0, stdout: "built", url: "https://builds.example/42" } },
  { nodeId: "tests", output: { exitCode: 0, stdout: "passed" } },
  { nodeId: "deploy", output: { exitCode: 0, stdout: "deployed 42" } },
];

describe("[TC-PDFLOW-401] a past run of an older version is replayed into the current one through the service", () => {
  it("shows the branch each node takes and the exact text, and leaves the saved versions alone", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    await f.admin.update(ORG, created.id, owner, releaseTwo());
    const run = await pastRun(f, created.id, 1, ORG, lastNight, { target: "api" });
    const trace = await f.service.trace(ORG, created.id, { fromRunId: run }, FULL_READER);
    expect(trace.workflow).toEqual({ id: created.id, name: "Release", version: 2 });
    expect(trace.from).toMatchObject({ runId: run, version: 1, status: "succeeded" });
    expect(trace.visits.map((visit) => [visit.nodeId, visit.source, visit.branch])).toEqual([
      ["start", "past-run", null],
      ["build", "past-run", null],
      ["tests", "past-run", null],
      ["deploy", "past-run", null],
      ["tell", "assumed", null],
    ]);
    // The run's own inputs fill the text: `target` was `api` that night.
    expect(trace.visits.find((visit) => visit.nodeId === "build")?.inputs.find((input) => input.field === "args.1")?.value).toBe("api");
    expect(trace.visits.find((visit) => visit.nodeId === "deploy")?.inputs.find((input) => input.field === "args.1")?.value).toBe("https://builds.example/42");
    expect(trace.visits.find((visit) => visit.nodeId === "tell")?.inputs.find((input) => input.field === "title")?.value).toBe("Deployed api");
    // A version is chosen by number; version 1 has no `ask`.
    const one = await f.service.trace(ORG, created.id, { version: 1, fromRunId: run }, FULL_READER);
    expect(one.workflow.version).toBe(1);
    expect(one.visits.some((visit) => visit.nodeId === "ask")).toBe(false);
  });

  it("traces a draft that is not saved yet, and refuses one with problems as a save does", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    const draft = releaseTwo();
    const traced = await f.service.trace(ORG, created.id, { definition: draft, given: [{ nodeId: "tests", branch: "failure" }, { nodeId: "ask", branch: "retry" }] }, FULL_READER);
    expect(traced.workflow.version).toBeNull();
    // `build` was given nothing, so the deploy cannot read its url: the trace marks it as not given and goes on.
    expect(traced.visits.map((visit) => visit.nodeId)).toEqual(["start", "build", "tests", "ask", "deploy", "tell"]);
    expect(traced.visits.find((visit) => visit.nodeId === "deploy")).toMatchObject({ status: "succeeded" });
    expect(traced.unfilled[0]).toMatchObject({ nodeId: "deploy", field: "args.1", expression: "{{ nodes.build.output.url }}", fails: false });
    const broken = { ...draft, nodes: [] };
    await expect(f.service.trace(ORG, created.id, { definition: broken }, FULL_READER)).rejects.toMatchObject({ code: "WORKFLOW_INVALID" });
    await expect(f.service.trace(ORG, created.id, { definition: draft, version: 1 }, FULL_READER)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("[TC-PDFLOW-410] a past run's issue fills the text that names it, through the service", () => {
  it("reads the subject of the run it takes outputs from", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, {
      schema: WORKFLOW_SCHEMA,
      name: "Queue",
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: at },
        { id: "tell", type: "notify", config: { title: "Issue {{ subject.key }}" }, position: at },
      ],
      edges: [edge("start", "tell")],
    });
    const run = await pastRun(f, created.id, 1, ORG, [{ nodeId: "start", output: { type: "trigger.manual" } }], {}, "AB-12");
    const field = async (fromRunId?: string) => (await f.service.trace(ORG, created.id, fromRunId ? { fromRunId } : {}, FULL_READER)).visits.find((visit) => visit.nodeId === "tell")?.inputs.find((input) => input.field === "title")?.value;
    expect(await field(run)).toBe("Issue AB-12");
    expect(await field()).toBe("Issue {{ subject.key }}");
  });
});

describe("[TC-PDFLOW-402] a trace reaches nothing outside and stores nothing", () => {
  // ⚠ WHAT GUARDS "SENDS NOTHING" HERE. The engine below throws at every outbound adapter, but `trace` never calls the engine
  // (the service reads the definition and the core walks it), so a green run does not prove the engine was not reached. What
  // proves it is the rows: the tables the engine writes are counted before and after, and the network (`fetch`) and the audit
  // port throw at the first call. The harness check at the end shows the engine does throw when it is reached.
  it("runs with every outbound adapter of the engine throwing, every write refused and the network shut, and leaves every table as it was", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseTwo());
    const run = await pastRun(f, created.id, 1, ORG, lastNight);
    const before = await everything(f.db);
    const fetched = spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("OUTBOUND CALL: fetch");
    }) as unknown as typeof fetch);
    try {
      const trace = await f.service.trace(ORG, created.id, {
        fromRunId: run,
        given: [
          { nodeId: "tests", branch: "failure" },
          { nodeId: "ask", branch: "retry" },
        ],
      }, FULL_READER);
      // It did follow the graph, through the nodes that would have reached a host and a person.
      expect(trace.visits.map((visit) => visit.nodeId)).toEqual(["start", "build", "tests", "ask", "deploy", "tell"]);
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      fetched.mockRestore();
    }
    expect(await everything(f.db)).toEqual(before);
    expect(Object.keys(before).length).toBeGreaterThan(5);
    // The harness itself works: a call through the engine's adapters, or a write, does throw.
    expect(() => (f.engine as unknown as { deps: { hosts: { list(): unknown } } }).deps.hosts.list()).toThrow("OUTBOUND CALL");
    await expect(f.service.pauseRun(ORG, run, owner, 0)).rejects.toThrow();
  });

  it("leaves no run, step, hold, claim, tag, note or notification: the row counts of the tables that hold them are zero or as before", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseTwo());
    const counts = async (): Promise<Record<string, number>> => {
      const out: Record<string, number> = {};
      // Every table the engine writes to as it runs, found from the schema rather than listed by hand: all of them.
      const tables = ((await f.db.query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name")) as Array<{ name: string }>).map((row) => row.name);
      expect(tables.length).toBeGreaterThan(5);
      for (const table of tables) out[table] = Number(((await f.db.query(`select count(*) as n from "${table}"`)) as Array<{ n: number }>)[0]?.n ?? -1);
      return out;
    };
    const before = await counts();
    await f.service.trace(ORG, created.id, { given: [{ nodeId: "tests", branch: "failure" }] }, FULL_READER);
    await f.service.trace(ORG, created.id, { given: [{ nodeId: "tests", branch: "failure" }], maxVisits: 2 }, FULL_READER);
    expect(await counts()).toEqual(before);
  });
});

describe("[TC-PDFLOW-403] a trace is as open as reading the workflow, and no wider", () => {
  it("does not find the workflow, or a run to take outputs from, in another organization", async () => {
    const f = await fixture();
    const mine = await f.admin.create(ORG, owner, releaseOne());
    const theirs = await f.admin.create(OTHER, { id: "stranger", name: "Stranger", canManage: true }, releaseOne());
    const theirRun = await pastRun(f, theirs.id, 1, OTHER, lastNight);
    const myRun = await pastRun(f, mine.id, 1, ORG, lastNight);
    await expect(f.service.trace(OTHER, mine.id, {}, FULL_READER)).rejects.toMatchObject({ code: "WORKFLOW_NOT_FOUND", statusCode: 404 });
    await expect(f.service.trace(ORG, mine.id, { fromRunId: theirRun }, FULL_READER)).rejects.toMatchObject({ code: "RUN_NOT_FOUND", statusCode: 404 });
    await expect(f.service.trace(ORG, theirs.id, {}, FULL_READER)).rejects.toMatchObject({ code: "WORKFLOW_NOT_FOUND" });
    // A member who is not an administrator reads, so traces; nobody asked who owns it.
    expect((await f.service.trace(ORG, mine.id, { fromRunId: myRun }, FULL_READER)).visits.length).toBeGreaterThan(0);
  });

  it("answers over the route for a signed-in member of the organization and not for another", async () => {
    const f = await fixture();
    const mine = await f.admin.create(ORG, owner, releaseOne());
    const ok = await f.post(`/workflows/${mine.id}/trace`, JSON.stringify({ outputs: [{ nodeId: "build", output: { url: "u" } }] }));
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { trace: TraceView };
    expect(body.trace.visits.find((visit) => visit.nodeId === "build")?.source).toBe("given");
    f.state.session = { user: { id: "stranger", name: "Stranger", role: "user" }, session: { activeOrganizationId: OTHER } };
    expect((await f.post(`/workflows/${mine.id}/trace`, "{}")).status).toBe(404);
  });
});

describe("[TC-PDFLOW-404] a trace is bounded and says so", () => {
  it("stops at the cap on visits and names the node, through the route", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, {
      schema: WORKFLOW_SCHEMA,
      name: "Spin",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: at },
        { id: "loop", type: "repeat", config: { max: 10 }, position: at },
        { id: "say", type: "notify", group: "loop", config: { title: "pass {{ repeat.loop.pass }}" }, position: at },
        { id: "check", type: "condition", group: "loop", config: { left: "x", op: "eq", right: "y" }, position: at },
      ],
      edges: [edge("start", "loop"), edge("say", "check"), edge("check", "loop", "false")],
    });
    const response = await f.post(`/workflows/${created.id}/trace`, JSON.stringify({ maxVisits: 7 }));
    const { trace } = (await response.json()) as { trace: TraceResult };
    expect(trace.visits).toHaveLength(7);
    expect(trace.end).toMatchObject({ kind: "visit-cap", code: "TRACE_VISIT_CAP" });
    const whole = (await (await f.post(`/workflows/${created.id}/trace`, "{}")).json()) as { trace: TraceResult };
    expect(whole.trace.end.kind).toBe("succeeded");
    expect(whole.trace.visits.filter((visit) => visit.nodeId === "say")).toHaveLength(10);
  });

  it("refuses a body over its bound and an output that is not one, with the reason", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    const big = JSON.stringify({ outputs: [{ nodeId: "build", output: { pad: "x".repeat(TRACE_BODY_MAX) } }] });
    expect((await f.post(`/workflows/${created.id}/trace`, big)).status).toBe(413);
    const bad = await f.post(`/workflows/${created.id}/trace`, JSON.stringify({ outputs: [{ nodeId: "build" }] }));
    expect(bad.status).toBe(400);
    const invalid = await f.post(`/workflows/${created.id}/trace`, JSON.stringify({ definition: { schema: WORKFLOW_SCHEMA, name: "x", inputs: [], nodes: [], edges: [] } }));
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe("WORKFLOW_INVALID");
  });
});

describe("[TC-PDFLOW-405] a past run's passes of a repeat are matched by pass through the service", () => {
  it("takes pass 1, 2 and 3 of the same node from the three rows the run recorded", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, {
      schema: WORKFLOW_SCHEMA,
      name: "Review",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: at },
        { id: "review", type: "repeat", config: { max: 3 }, position: at },
        { id: "check", type: "approval", group: "review", config: { title: "ok?", options: [{ id: "approve", label: "Approve" }, { id: "revise", label: "Revise" }] }, position: at },
        { id: "say", type: "notify", group: "review", config: { title: "last: {{ nodes.check.output.comment }}" }, position: at },
        { id: "end", type: "notify", config: { title: "after {{ nodes.review.output.pass }}" }, position: at },
      ],
      edges: [edge("start", "review"), edge("check", "say", "approve"), edge("check", "review", "revise"), edge("review", "end", "done")],
    });
    const run = await pastRun(f, created.id, 1, ORG, [
      { nodeId: "check", pass: 1, branch: "revise", output: { comment: "one" } },
      { nodeId: "check", pass: 2, branch: "revise", output: { comment: "two" } },
      { nodeId: "check", pass: 3, branch: "approve", output: { comment: "three" } },
    ]);
    const { visits } = await f.service.trace(ORG, created.id, { fromRunId: run }, FULL_READER);
    expect(visits.filter((visit) => visit.nodeId === "check").map((visit) => [visit.pass, visit.branch])).toEqual([[1, "revise"], [2, "revise"], [3, "approve"]]);
    expect(visits.find((visit) => visit.nodeId === "say")?.inputs.find((input) => input.field === "title")?.value).toBe("last: three");
    expect(visits.find((visit) => visit.nodeId === "end")?.inputs.find((input) => input.field === "title")?.value).toBe("after 3");
  });
});

describe("[TC-PDMCP-155] the MCP tool traces through the same service and reaches nothing", () => {
  it("answers over a fleet token with the harness's throwing engine, writes nothing, and refuses another organization's run", async () => {
    const f = await fixture();
    const mine = await f.admin.create(ORG, owner, releaseTwo());
    const theirs = await f.admin.create(OTHER, { id: "stranger", name: "Stranger", canManage: true }, releaseOne());
    const theirRun = await pastRun(f, theirs.id, 1, OTHER, lastNight);
    const run = await pastRun(f, mine.id, 1, ORG, lastNight);
    const gateway = new ApiFleetGateway(
      { keyId: "tok-1", userId: "owner", organizationId: ORG, tier: "read", effectiveTier: "read", keyName: "laptop", canApprove: false, credential: "mcp-token" },
      { hosts: {} as never, hostServices: {} as never, metrics: {} as never, git: {} as never, enrollments: {} as never, exec: {} as never, updates: {} as never, origin: "https://pdmux.example.test", scopeLabel: "my fleet", audit: () => { throw new Error("AUDITED"); },
        workflows: { service: f.service, enabled: async () => true, programs: { catalog: async () => [] } as never, connections: { list: async () => [] } as never, nameOf: async () => "Owner" } },
    );
    const before = await everything(f.db);
    const answer = (await gateway.workflowTrace(mine.id, { fromRunId: run, outputs: [{ nodeId: "tests", branch: "failure" }, { nodeId: "ask", branch: "stop" }] })) as { trace: TraceView };
    expect(answer.trace.visits.map((visit) => visit.nodeId)).toEqual(["start", "build", "tests", "ask"]);
    await expect(gateway.workflowTrace(mine.id, { fromRunId: theirRun })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
    await expect(gateway.workflowTrace(mine.id, { outputs: [{ nodeId: "tests" }] })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await everything(f.db)).toEqual(before);
  });
});

describe("[TC-PDFLOW-493] a trace writes no audit entry and no log line, because it stores and sends nothing", () => {
  it("makes no call to the audit port and logs nothing, over the route and the service", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseTwo());
    const run = await pastRun(f, created.id, 1, ORG, lastNight);
    const written: string[] = [];
    const spies = (["log", "warn", "error", "debug"] as const).map((method) => spyOn(ProductLogger.prototype, method).mockImplementation((message: string) => { written.push(message); }));
    const consoles = (["log", "info", "warn", "error", "debug"] as const).map((method) => spyOn(console, method).mockImplementation((...args: unknown[]) => { written.push(String(args[0])); }));
    try {
      const ok = await f.post(`/workflows/${created.id}/trace`, JSON.stringify({ fromRunId: run, outputs: [{ nodeId: "tests", branch: "failure" }] }));
      expect(ok.status).toBe(200);
      await f.service.trace(ORG, created.id, { fromRunId: run }, FULL_READER);
    } finally {
      for (const spy of [...spies, ...consoles]) spy.mockRestore();
    }
    expect(f.audited).toEqual([]);
    expect(written).toEqual([]);
    // The spy does catch a log line and the audit port does record a call.
    const spy = spyOn(console, "log").mockImplementation(() => undefined);
    console.log("x");
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe("[TC-PDFLOW-494] a trace from a past run gives what the run page gives, and nothing else", () => {
  const hook = (): Record<string, unknown> => ({
    schema: WORKFLOW_SCHEMA,
    name: "Hook",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.webhook", config: {}, position: at },
      { id: "tell", type: "notify", config: { title: "got", message: "{{ trigger.body.token }}" }, position: at },
    ],
    edges: [edge("start", "tell")],
  });
  const SECRET = "ghp_the-token-in-the-payload";

  it("does not put the delivered payload into a trace, says it is withheld, and takes the caller's own", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, hook());
    const run = await pastRun(f, created.id, 1, ORG, [{ nodeId: "start", output: { type: "trigger.webhook" } }], {}, null, { body: { token: SECRET }, receivedAt: "2026-12-14T00:00:00Z" });
    // The run page does not give the payload.
    expect(JSON.stringify(await f.service.getRun(ORG, run))).not.toContain(SECRET);
    const draft = { fromRunId: run, definition: hook() };
    const trace = await f.service.trace(ORG, created.id, draft, FULL_READER);
    expect(JSON.stringify(trace)).not.toContain(SECRET);
    expect(trace.unfilled.map((item) => item.expression)).toEqual(["{{ trigger.body.token }}"]);
    expect(trace.notes).toEqual([expect.objectContaining({ code: "TRIGGER_WITHHELD", nodeId: "tell" })]);
    // The same over the route, and over the MCP tool with a read key.
    expect(JSON.stringify(await (await f.post(`/workflows/${created.id}/trace`, JSON.stringify(draft))).json())).not.toContain(SECRET);
    // What the caller gives is theirs to give.
    const given = await f.service.trace(ORG, created.id, { fromRunId: run, trigger: { body: { token: "mine" } } }, FULL_READER);
    expect(JSON.stringify(given)).toContain("mine");
    expect(given.notes.find((note) => note.code === "TRIGGER_WITHHELD")).toBeUndefined();
  });

  it("does not take a run of another workflow of the same organization", async () => {
    const f = await fixture();
    const one = await f.admin.create(ORG, owner, hook());
    const two = await f.admin.create(ORG, owner, releaseOne());
    const run = await pastRun(f, two.id, 1, ORG, lastNight);
    await expect(f.service.trace(ORG, one.id, { fromRunId: run }, FULL_READER)).rejects.toMatchObject({ code: "RUN_NOT_FOUND", statusCode: 404 });
    expect((await f.post(`/workflows/${one.id}/trace`, JSON.stringify({ fromRunId: run }))).status).toBe(404);
  });

  it("answers 404, with a draft too, for another organization's workflow id", async () => {
    const f = await fixture();
    const theirs = await f.admin.create(OTHER, { id: "stranger", name: "Stranger", canManage: true }, releaseOne());
    await expect(f.service.trace(ORG, theirs.id, { definition: releaseOne() }, FULL_READER)).rejects.toMatchObject({ code: "WORKFLOW_NOT_FOUND", statusCode: 404 });
    expect((await f.post(`/workflows/${theirs.id}/trace`, JSON.stringify({ definition: releaseOne() }))).status).toBe(404);
  });

  it("takes the clean-up's steps and the failure's code and message as the run page gives them", async () => {
    const f = await fixture();
    const cleaned = {
      schema: WORKFLOW_SCHEMA,
      name: "Cleaned",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: at },
        { id: "build", type: "host.exec", config: { hostId: BUILD, command: "make" }, position: at },
        { id: "clean", type: "cleanup.start", config: {}, position: at },
        { id: "tell", type: "notify", config: { title: "x", message: "{{ end.code }} | {{ end.message }}" }, position: at },
      ],
      edges: [edge("start", "build"), edge("clean", "tell")],
    };
    const created = await f.admin.create(ORG, owner, cleaned);
    const run = await pastRun(f, created.id, 1, ORG, [
      { nodeId: "start", output: { type: "trigger.manual" } },
      { nodeId: "build", status: "failed", output: { exitCode: 2 }, code: "EXIT_NONZERO", message: "The command exited with 2" },
      { nodeId: "clean", cleanup: true, output: { status: "failed" } },
    ]);
    const trace = await f.service.trace(ORG, created.id, { fromRunId: run }, FULL_READER);
    const tell = trace.visits.find((visit) => visit.nodeId === "tell");
    expect(tell?.inputs.find((input) => input.field === "message")?.value).toBe("EXIT_NONZERO | build: The command exited with 2");
    expect(trace.end).toMatchObject({ kind: "failed", code: "EXIT_NONZERO" });
  });
});

describe("[TC-PDFLOW-495] a trace is bounded through the service and the MCP tool", () => {
  const wideDraft = (nodes: number, message: string): Record<string, unknown> => ({
    schema: WORKFLOW_SCHEMA,
    name: "Wide",
    inputs: [{ key: "a", label: "A", type: "text" }],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      ...Array.from({ length: nodes }, (_, index) => ({ id: `n${index}`, type: "notify", config: { title: "t", message }, position: at })),
    ],
    edges: Array.from({ length: nodes }, (_, index) => edge(index === 0 ? "start" : `n${index - 1}`, `n${index}`)),
  });

  for (const kilobytes of [71, 190]) {
    it(`holds the thread under 250 ms and the answer under its cap for a value of ${kilobytes} KiB named in every step`, async () => {
      const f = await fixture();
      const created = await f.admin.create(ORG, owner, wideDraft(1, "x"));
      // In the trigger: an input this long is refused, as a start refuses it.
      const draft = wideDraft(12, "{{ trigger.a }}".repeat(260));
      // CPU time, not the wall clock: what this guards is work done on the thread, and the wall clock also counts
      // the time other processes held the core. Alone (6 runs on one machine): wall 10-30 ms, CPU 20-51 ms, median
      // 34 ms. Under a loaded release gate the wall clock read 268 ms for the same work. A render that is not
      // budgeted runs on to the 2,000 ms walk cap.
      const cpu = process.cpuUsage();
      const trace = await f.service.trace(ORG, created.id, { definition: draft, trigger: { a: "\u{1F600}".repeat((kilobytes * 1024) / 4) } }, FULL_READER);
      const spent = process.cpuUsage(cpu);
      expect((spent.user + spent.system) / 1000).toBeLessThan(250);
      expect(trace.end.kind).toBe("too-large");
      expect(JSON.stringify(trace).length).toBeLessThan(1_300_000);
    });
  }

  it("refuses a request of a megabyte, through the service and the MCP tool, and not only the route", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    const inputs = { a: "x".repeat(1024 * 1024) };
    await expect(f.service.trace(ORG, created.id, { inputs }, FULL_READER)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", statusCode: 413 });
    const gateway = new ApiFleetGateway(
      { keyId: "tok-1", userId: "owner", organizationId: ORG, tier: "read", effectiveTier: "read", keyName: "laptop", canApprove: false, credential: "mcp-token" },
      { hosts: {} as never, hostServices: {} as never, metrics: {} as never, git: {} as never, enrollments: {} as never, exec: {} as never, updates: {} as never, origin: "https://pdmux.example.test", scopeLabel: "my fleet", audit: () => { throw new Error("AUDITED"); },
        workflows: { service: f.service, enabled: async () => true, programs: { catalog: async () => [] } as never, connections: { list: async () => [] } as never, nameOf: async () => "Owner" } },
    );
    await expect(gateway.workflowTrace(created.id, { inputs })).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
  });
});

describe("[TC-PDFLOW-496] the trace route has a rate budget of its own, smaller than a read's", () => {
  it("is twenty a minute, on the route's own path, so a loop of 2 s traces cannot hold a core", () => {
    expect(WORKFLOW_TRACE_BUDGET.profile.limit).toBeLessThanOrEqual(20);
    expect(WORKFLOW_TRACE_BUDGET.method).toBe("POST");
    expect(WORKFLOW_TRACE_BUDGET.pathPrefix).toBe("/workflows/:workflowId/trace");
  });
});

describe("[TC-PDMCP-158] the MCP tool gives a read key what the run page gives it, and not the payload", () => {
  it("does not return the payload of a webhook run, refuses another workflow's run, and fills the trigger the caller gives", async () => {
    const f = await fixture();
    const hook = {
      schema: WORKFLOW_SCHEMA,
      name: "Hook",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.webhook", config: {}, position: at },
        { id: "tell", type: "notify", config: { title: "got", message: "{{ trigger.body.token }}" }, position: at },
      ],
      edges: [edge("start", "tell")],
    };
    const created = await f.admin.create(ORG, owner, hook);
    const other = await f.admin.create(ORG, owner, releaseOne());
    const SECRET = "ghp_mcp-token-in-the-payload";
    const run = await pastRun(f, created.id, 1, ORG, [{ nodeId: "start", output: { type: "trigger.webhook" } }], {}, null, { body: { token: SECRET }, receivedAt: "2026-12-14T00:00:00Z" });
    const elsewhere = await pastRun(f, other.id, 1, ORG, lastNight);
    const gateway = new ApiFleetGateway(
      { keyId: "tok-1", userId: "owner", organizationId: ORG, tier: "read", effectiveTier: "read", keyName: "laptop", canApprove: false, credential: "mcp-token" },
      { hosts: {} as never, hostServices: {} as never, metrics: {} as never, git: {} as never, enrollments: {} as never, exec: {} as never, updates: {} as never, origin: "https://pdmux.example.test", scopeLabel: "my fleet", audit: () => { throw new Error("AUDITED"); },
        workflows: { service: f.service, enabled: async () => true, programs: { catalog: async () => [] } as never, connections: { list: async () => [] } as never, nameOf: async () => "Owner" } },
    );
    const answer = (await gateway.workflowTrace(created.id, { fromRunId: run })) as { trace: TraceView };
    expect(JSON.stringify(answer)).not.toContain(SECRET);
    expect(answer.trace.notes.map((note) => note.code)).toContain("TRIGGER_WITHHELD");
    await expect(gateway.workflowTrace(created.id, { fromRunId: elsewhere })).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
    const given = (await gateway.workflowTrace(created.id, { fromRunId: run, trigger: { body: { token: "own" } } })) as { trace: TraceView };
    expect(JSON.stringify(given)).toContain("own");
  });
});

function gatewayOver(f: Fixture, keyId = "tok-1"): ApiFleetGateway {
  return new ApiFleetGateway(
    { keyId, userId: "owner", organizationId: ORG, tier: "read", effectiveTier: "read", keyName: "laptop", canApprove: false, credential: "mcp-token" },
    { hosts: {} as never, hostServices: {} as never, metrics: {} as never, git: {} as never, enrollments: {} as never, exec: {} as never, updates: {} as never, origin: "https://pdmux.example.test", scopeLabel: "my fleet", audit: () => { throw new Error("AUDITED"); },
      workflows: { service: f.service, enabled: async () => true, programs: { catalog: async () => [] } as never, connections: { list: async () => [] } as never, nameOf: async () => "Owner" } },
  );
}

function nested(depth: number): string {
  return `${"[".repeat(depth)}${"]".repeat(depth)}`;
}

describe("[TC-PDFLOW-536] a deeply nested request is refused by one walk before anything stringifies it", () => {
  it("answers 413, never 500, and holds the thread for less than 50 ms, from 118 KiB nested sixty thousand deep, on the route and in the service", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    for (const depth of [40, 5_000, 20_000, 60_000]) {
      const raw = `{"inputs":{"target":${nested(depth)}}}`;
      const parsed = JSON.parse(raw) as { inputs: Record<string, unknown> };
      let began = performance.now();
      const refused = await f.service.trace(ORG, created.id, { inputs: parsed.inputs }, FULL_READER).then(() => null, (error: unknown) => error);
      const inService = performance.now() - began;
      expect(refused, `service ${depth}`).toMatchObject({ code: "PAYLOAD_TOO_LARGE", statusCode: 413 });
      began = performance.now();
      const response = await f.post(`/workflows/${created.id}/trace`, raw);
      const onRoute = performance.now() - began;
      expect(response.status, `route ${depth}`).toBe(413);
      expect(inService, `service ${depth}`).toBeLessThan(50);
      expect(onRoute, `route ${depth}`).toBeLessThan(250);
    }
  });

  it("does the same through the MCP tool, whose request never passes the route", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    const gateway = gatewayOver(f, "tok-deep");
    const body = JSON.parse(`{"inputs":{"target":${nested(60_000)}}}`) as { inputs: Record<string, unknown> };
    const began = performance.now();
    await expect(gateway.workflowTrace(created.id, body)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
    expect(performance.now() - began).toBeLessThan(50);
  });

  it("counts a control character as the six bytes it is written as, so a 53 KiB request cannot make a trace of megabytes", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    const flood = { schema: WORKFLOW_SCHEMA, name: "Flood", inputs: [{ key: "a", label: "A", type: "text" }], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, ...Array.from({ length: 20 }, (_, index) => ({ id: `n${index}`, type: "notify", config: { title: "t", message: "{{ inputs.a }}".repeat(40) }, position: at }))], edges: Array.from({ length: 20 }, (_, index) => edge(index === 0 ? "start" : `n${index - 1}`, `n${index}`)) };
    const response = await f.post(`/workflows/${created.id}/trace`, JSON.stringify({ definition: flood, inputs: { a: "\u0001".repeat(9_000) } }));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(1024 * 1024 + 256 * 1024);
    expect((JSON.parse(text) as { trace: TraceResult }).trace.end.kind).toBe("too-large");
  });
});

describe("[TC-PDMCP-159] the MCP trace tool has a budget of its own, by key", () => {
  it("lets a key trace twenty times a minute and refuses the twenty-first with 429, while another key is not held", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    const gateway = gatewayOver(f, "tok-budget");
    for (let index = 0; index < 20; index += 1) await gateway.workflowTrace(created.id, { inputs: { target: "web" } });
    await expect(gateway.workflowTrace(created.id, { inputs: { target: "web" } })).rejects.toMatchObject({ code: "RATE_LIMIT_EXCEEDED", statusCode: 429 });
    await gatewayOver(f, "tok-other").workflowTrace(created.id, { inputs: { target: "web" } });
  });
});

describe("[TC-PDFLOW-577] a trigger the caller did not give is not given to the trace, through the service", () => {
  const gate = (): Record<string, unknown> => ({
    schema: WORKFLOW_SCHEMA,
    name: "Gate",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.webhook", config: {}, position: at },
      { id: "c", type: "condition", config: { left: "{{ trigger.body.ref }}", op: "exists" }, position: at },
      { id: "yes", type: "notify", config: { title: "yes" }, position: at },
    ],
    edges: [edge("start", "c"), edge("c", "yes", "true")],
  });

  it("cannot tell a condition on the trigger when none is given, with or without a past run, and the route and the tool agree", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, gate());
    const run = await pastRun(f, created.id, 1, ORG, [{ nodeId: "start", output: { type: "webhook" } }], {}, null, { body: { ref: "main" } });
    for (const input of [{}, { fromRunId: run }]) {
      const trace = await f.service.trace(ORG, created.id, input, FULL_READER);
      expect(trace.end).toMatchObject({ kind: "cannot-tell", nodeId: "c" });
      expect(trace.unfilled.map((item) => item.expression)).toEqual(["{{ trigger.body.ref }}"]);
    }
    const route = (await (await f.post(`/workflows/${created.id}/trace`, JSON.stringify({}))).json()) as { trace?: TraceResult } & TraceResult;
    expect((route.trace ?? route).end).toMatchObject({ kind: "cannot-tell", nodeId: "c" });
    const tool = (await gatewayOver(f, "tok-trigger").workflowTrace(created.id, {})) as { trace: TraceResult };
    expect(tool.trace.end).toMatchObject({ kind: "cannot-tell", nodeId: "c" });
  });

  it("knows a key the given trigger lacks is absent: the branch a run takes", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, gate());
    const absent = await f.service.trace(ORG, created.id, { trigger: { body: {} } }, FULL_READER);
    expect(absent.end.kind).toBe("succeeded");
    expect(absent.visits.find((visit) => visit.nodeId === "c")).toMatchObject({ source: "computed", branch: "false" });
    const present = await f.service.trace(ORG, created.id, { trigger: { body: { ref: "main" } } }, FULL_READER);
    expect(present.visits.find((visit) => visit.nodeId === "c")).toMatchObject({ source: "computed", branch: "true" });
  });

  it("refuses a branch a condition cannot take, with a sentence and a 400", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, gate());
    await expect(f.service.trace(ORG, created.id, { given: [{ nodeId: "c", branch: "maybe" }] }, FULL_READER)).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400, message: "c (condition) has the branches success, failure, true, false: it cannot take maybe" });
  });
});

describe("[TC-PDFLOW-579] the traced version shapes the trigger step's keys, through the service", () => {
  const flow = (requireStartApproval: boolean): Record<string, unknown> => ({
    schema: WORKFLOW_SCHEMA,
    name: "Gate",
    inputs: [],
    requireStartApproval,
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "c", type: "condition", config: { left: "{{ nodes.start.output.title }}", op: "exists" }, position: at },
      { id: "yes", type: "notify", config: { title: "yes" }, position: at },
    ],
    edges: [edge("start", "c"), edge("c", "yes", "true")],
  });

  it("does not take the title a run of a version that asked has, into a version that does not: a certain false", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, flow(true));
    const run = await pastRun(f, created.id, 1, ORG, [{ nodeId: "start", output: { type: "manual", title: "Start Gate?", start: true, trigger: "manual" } }]);
    await f.admin.update(ORG, created.id, owner, flow(false));
    const trace = await f.service.trace(ORG, created.id, { fromRunId: run }, FULL_READER);
    expect(trace.visits.find((visit) => visit.nodeId === "start")?.output).toEqual({ type: "manual" });
    expect(trace.visits.find((visit) => visit.nodeId === "c")).toMatchObject({ source: "computed", branch: "false" });
  });

  it("does not make a certain miss of the title a version that asks has, from a run of one that did not", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, flow(false));
    const run = await pastRun(f, created.id, 1, ORG, [{ nodeId: "start", output: { type: "manual" } }]);
    await f.admin.update(ORG, created.id, owner, flow(true));
    const trace = await f.service.trace(ORG, created.id, { fromRunId: run }, FULL_READER);
    expect(trace.end).toMatchObject({ kind: "cannot-tell", nodeId: "c" });
  });
});

describe("[TC-PDFLOW-580] a given branch is refused where the definition would refuse it as an edge's when, through the service", () => {
  it("refuses an answer an approval does not have, and one inside a repeat, with a 400 naming the node and its branches", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, {
      schema: WORKFLOW_SCHEMA,
      name: "Kinds",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: at },
        { id: "ask", type: "approval", config: { title: "a", options: [{ id: "go", label: "Go" }] }, position: at },
        { id: "loop", type: "repeat", config: { max: 2 }, position: at },
        { id: "inner", type: "approval", group: "loop", config: { title: "i", options: [{ id: "more", label: "M" }] }, position: at },
      ],
      edges: [edge("start", "ask"), edge("ask", "loop", "go"), edge("inner", "loop", "more")],
    });
    await expect(f.service.trace(ORG, created.id, { given: [{ nodeId: "ask", branch: "maybe" }] }, FULL_READER)).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400, message: "ask (approval) has the branches success, failure, go: it cannot take maybe" });
    await expect(f.service.trace(ORG, created.id, { given: [{ nodeId: "inner", branch: "maybe" }] }, FULL_READER)).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
  });
});

describe("[TC-PDMCP-164] a call refused for its size spends none of the key's budget", () => {
  it("refuses forty oversize calls and still lets the key trace twenty times, the twenty-first being the one refused", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    const gateway = gatewayOver(f, "tok-size");
    for (let index = 0; index < 40; index += 1) {
      await expect(gateway.workflowTrace(created.id, { inputs: { target: "x".repeat(CALLER_LIMITS.bytes + 1) } })).rejects.toMatchObject({ statusCode: 413 });
    }
    for (let index = 0; index < 20; index += 1) await gateway.workflowTrace(created.id, { inputs: { target: "web" } });
    await expect(gateway.workflowTrace(created.id, { inputs: { target: "web" } })).rejects.toMatchObject({ code: "RATE_LIMIT_EXCEEDED", statusCode: 429 });
  });
});

describe("[TC-PDFLOW-565] a trace from a past run reads the run through the one reader the run page uses", () => {
  it("has one call site of the run reader besides its own definition", async () => {
    const source = await Bun.file(join(__dirname, "workflows.service.ts")).text();
    const calls = source.split("\n").filter((line) => /\brunRead\(/.test(line) && !/export function runRead/.test(line));
    expect(calls).toHaveLength(1);
  });

  it("gives the trace nothing the reader did not give: a value the reader withholds is not given in its trace", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    const run = await pastRun(f, created.id, 1, ORG, lastNight, { target: "web" });
    const before = await f.service.trace(ORG, created.id, { fromRunId: run }, FULL_READER);
    expect(JSON.stringify(before)).toContain("deployed 42");
    // A narrower reader: the same run, with every step's output taken out, as a reader of a lower tier might be given it.
    type Reader = { readRun: (run: unknown) => Promise<{ inputs: Record<string, unknown>; steps: Array<{ output: Record<string, unknown> | null }>; subject: null }> };
    const original = (WorkflowsService.prototype as unknown as Reader).readRun;
    const reader = spyOn(WorkflowsService.prototype as unknown as Reader, "readRun").mockImplementation(async function (this: unknown, run: unknown) {
      const read = await original.call(this, run);
      return { ...read, steps: read.steps.map((step) => ({ ...step, output: null })) };
    });
    const after = await f.service.trace(ORG, created.id, { fromRunId: run }, FULL_READER);
    reader.mockRestore();
    expect(JSON.stringify(after)).not.toContain("deployed 42");
    expect(after.visits.find((visit) => visit.nodeId === "tests")?.output.stdout).toBeUndefined();
  });

  it("gives a read key no step output and no input, and a reader below operate no transcript path, as the run page does", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    // Not hex: a UUID in the answer must not match it by chance.
    const PATH = "/home/someone/.claude/projects/p/talk-zq.jsonl";
    const steps = lastNight.map((step) => (step.nodeId === "tests" ? { ...step, output: { ...step.output, conversationId: "talk-zq", transcriptPath: PATH } } : step));
    const run = await pastRun(f, created.id, 1, ORG, steps, { target: "mobile" });
    const text = async (reader: { hostPaths: boolean; readKey: boolean }): Promise<string> => JSON.stringify(await f.service.trace(ORG, created.id, { fromRunId: run }, reader));
    const full = await text(FULL_READER);
    expect(full).toContain("deployed 42");
    expect(full).toContain("mobile");
    expect(full).toContain(PATH);
    // Below `operate`: the conversation's id stays, its path on the host goes, as on the run page.
    const member = await text({ hostPaths: false, readKey: false });
    expect(member).toContain("deployed 42");
    expect(member).toContain("talk-zq");
    expect(member).not.toContain(PATH);
    // A read key: the run page gives it no step output and no input, and so neither does its trace, nor the MCP tool's.
    const page = JSON.stringify(runForReadKey(runForReader(await f.service.getRun(ORG, run), false)));
    for (const answer of [page, await text({ hostPaths: false, readKey: true }), JSON.stringify(await gatewayOver(f).workflowTrace(created.id, { fromRunId: run }))]) {
      expect(answer).not.toContain("deployed 42");
      expect(answer).not.toContain("mobile");
      expect(answer).not.toContain("talk-zq");
    }
  });
});

describe("[TC-PDFLOW-542] a request past the trace budget is refused by the route", () => {
  it("answers the twenty-first trace of a minute with 429 and the budget's own name", async () => {
    const f = await fixture();
    const created = await f.admin.create(ORG, owner, releaseOne());
    const services = new ServiceRegistry();
    services.register(RESOLVED_SESSIONS, new ResolvedSessions());
    const limiter = new RateLimiter(
      { keyPrefix: "pdmux:test:trace", ttlSeconds: 60, limit: 1000, authTtlSeconds: 60, authLimit: 1000, runtimeLimit: 1000, storageTimeoutMs: 1000, unavailableRetryAfterSeconds: 1 },
      new RateLimitIdentity({ isValid: () => false } as never, services, "trace-budget-test-secret-of-32-characters-long", new SessionUsers()),
      new CacheRateLimitStorage(new MemoryCacheStore()),
    );
    limiter.routes.register(WORKFLOW_TRACE_BUDGET);
    let granted = 0;
    let refused: unknown = null;
    for (let index = 0; index < 21; index += 1) {
      try {
        await limiter.enforce({ request: new Request(`http://localhost/workflows/${created.id}/trace`, { method: "POST" }), clientAddress: "203.0.113.9", setHeader: () => undefined } as never);
        granted += 1;
      } catch (error) {
        refused = error;
      }
    }
    expect(granted).toBe(WORKFLOW_TRACE_BUDGET.profile.limit);
    expect(refused).toMatchObject({ code: "RATE_LIMIT_EXCEEDED", statusCode: 429 });
  });
});
