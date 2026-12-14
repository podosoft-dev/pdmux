/**
 * The workflow engine against a real PostgreSQL: the paths the SQLite engine spec cannot see.
 *
 * ⚠ SQLITE ACCEPTS WHAT POSTGRESQL REFUSES, AND ONE ENGINE PATH RUNS ONLY ON POSTGRESQL. The engine spec
 * (`src/workflows/workflow-engine.spec.ts`) runs on SQLite, which stores a NUL in text and a lone surrogate
 * in JSON without a word, and the engine takes an issue's advisory lock only when the driver is PostgreSQL.
 * On 2026-12-14 a NUL in that lock's text failed every `issue.find` with a hold rule on a real database,
 * with the engine spec green. This file runs those paths on the database the product runs on.
 *
 * It runs only through `bun run test:migrations` (the migration gate's throwaway, labelled container,
 * started and removed by `tools/test-migration-upgrade.mjs`), in a database of its own made from the
 * product's migrations. It is not in the plain `bun test`, which reads `src` only.
 */
import { beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource, type DataSourceOptions } from "typeorm";
import { WORKFLOW_SCHEMA } from "@pdmux/core";
import type { AuditEntry } from "../src/audit/audit-events";
import { AutomationSlot } from "../src/automation/automation-slot.entity";
import { AutomationSlots } from "../src/automation/automation-slots";
import { AppException } from "../src/common/app-exception";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { FLEET_SETTING_DEFAULTS } from "../src/fleet/fleet-settings";
import type { EgressResponse, EgressSender } from "../src/http-connections/http-egress";
import type { ResolvedConnection } from "../src/http-connections/http-connections.service";
import { ISSUE_FIELD_MAX } from "../src/issue-trackers/issue-detail";
import { FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, WorkflowEngine, type EngineDependencies } from "../src/workflows/workflow-engine";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "../src/workflows/workflow.entity";
import { WorkflowsService, type WorkflowActor } from "../src/workflows/workflows.service";

if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this fixture only through bun run test:migrations: it needs the gate's throwaway PostgreSQL");
}

setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

const ORG = "personal:owner";
/**
 * Every test starts its runs as a person of its own: runs a test leaves open (waiting on a person) would
 * otherwise count against the next test's owner cap (`OWNER_RUN_CAP`), and its runs would only queue.
 */
let OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: true };
beforeEach(() => {
  OWNER = { id: `owner-${randomUUID().slice(0, 8)}`, name: "Owner", canManage: true };
});
/** The engine's own bound on a kept HTTP text (`HTTP_TEXT_KEPT`, not exported). */
const HTTP_TEXT_KEPT = 16 * 1024;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** One database for the whole file, made from the product's migrations, as a server's is. */
let database: Promise<DataSource> | null = null;
function migrated(): Promise<DataSource> {
  database ??= (async () => {
    const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
    const name = `pdmux_engine_${randomUUID().replaceAll("-", "")}`;
    const admin = new DataSource({ ...base, entities: [], migrations: [] } as DataSourceOptions);
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${name}"`);
    await admin.destroy();
    // As a server's is made: the Better Auth schema, then the product's migrations, by the same runner.
    const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], {
      cwd: join(__dirname, ".."), env: { ...process.env, POSTGRES_DB: name }, stdout: "pipe", stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
    const source = createAppDataSource({ ...base, database: name } as DataSourceOptions);
    await source.initialize();
    return source;
  })();
  return database;
}

interface Job {
  name: string;
  payload: unknown;
  dueAt: number;
}

interface Harness {
  db: DataSource;
  engine: WorkflowEngine;
  service: WorkflowsService;
  clock: { now: number };
  steps(runId: string): Promise<Map<string, WorkflowStep>>;
  run(runId: string): Promise<WorkflowRun>;
  drain(): Promise<void>;
  /** Waits for every answer in flight to be written, then runs what follows. */
  settle(): Promise<void>;
}

/** The engine on the migrated database, with a tracker that answers through `send`; no host is reached. */
async function harness(send: EgressSender): Promise<Harness> {
  const db = await migrated();
  const clock = { now: Date.now() };
  const jobs: Job[] = [];
  const keys = new Set<string>();
  const audits: AuditEntry[] = [];
  const repos = {
    workflows: db.getRepository(Workflow),
    versions: db.getRepository(WorkflowVersion),
    runs: db.getRepository(WorkflowRun),
    steps: db.getRepository(WorkflowStep),
  };
  const unused = (): never => {
    throw new Error("No session is used in this file");
  };
  const connections = new Map<string, ResolvedConnection>([
    ["github", { id: randomUUID(), name: "github", target: { origin: "https://api.github.com", basePath: "" }, methods: ["GET", "POST", "PATCH"], headers: {}, internal: false, kind: "github", deployment: null, siteUrl: null }],
    ["service", { id: randomUUID(), name: "service", target: { origin: "https://service.example", basePath: "" }, methods: ["GET"], headers: {}, internal: false, kind: "http", deployment: null, siteUrl: null }],
  ]);
  const deps: EngineDependencies = {
    repos,
    slots: new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now),
    dispatch: { submit: unused, get: unused, waitFor: unused, lease: unused, renewLease: unused, releaseLease: unused, acknowledgeIntervention: unused, withdraw: unused } as unknown as EngineDependencies["dispatch"],
    hosts: {
      list: async () => [],
      getView: async () => {
        throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      },
      getById: async () => null,
      heartbeatReceivedAt: () => null,
    },
    exec: { run: unused },
    settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: false }) },
    authority: { ceilingFor: async () => "admin" },
    queue: {
      enqueue: async (name, payload, options) => {
        if (options?.deduplicationKey) {
          if (keys.has(options.deduplicationKey)) return;
          keys.add(options.deduplicationKey);
        }
        jobs.push({ name, payload, dueAt: clock.now + (options?.delayMs ?? 0) });
      },
      schedule: async () => undefined,
      unschedule: async () => undefined,
    },
    flags: { workflows: async () => true, automation: async () => true },
    audit: (entry) => {
      audits.push(entry);
    },
    connections: { resolve: async (_organizationId, name) => connections.get(name) ?? null },
    http: send,
    now: () => clock.now,
  };
  const engine = new WorkflowEngine(deps);
  const service = new WorkflowsService(repos, engine, () => clock.now);
  const drain = async (): Promise<void> => {
    for (let ran = 0; ; ran++) {
      const index = jobs.findIndex((job) => job.dueAt <= clock.now);
      if (index < 0) return;
      if (ran > 2_000) throw new Error("The queue did not settle");
      const [job] = jobs.splice(index, 1);
      if (job?.name === FLOW_START_JOB) await engine.start(job.payload);
      else if (job?.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload);
      else if (job?.name === FLOW_STEP_JOB) await engine.step(job.payload);
    }
  };
  return {
    db,
    engine,
    service,
    clock,
    async steps(runId) {
      const rows = await repos.steps.find({ where: { runId } });
      return new Map(rows.map((row) => [row.nodeId, row]));
    },
    run: (runId) => repos.runs.findOneOrFail({ where: { id: runId } }),
    drain,
    async settle() {
      for (let round = 0; round < 3; round++) {
        for (let tries = 0; tries < 1_000; tries++) {
          if ((await repos.steps.countBy({ status: "waiting", wakeKind: "http" })) === 0) break;
          if (jobs.some((job) => job.name === FLOW_STEP_JOB && job.dueAt <= clock.now)) break;
          await Bun.sleep(5);
        }
        await drain();
      }
    },
  };
}

function definition(nodes: Json[], edges: Array<[string, string, string?]>, extra: Json = {}): Json {
  const at = { x: 0, y: 0 };
  return {
    schema: WORKFLOW_SCHEMA,
    name: `Flow ${randomUUID().slice(0, 8)}`,
    inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, ...nodes.map((node) => ({ position: at, config: {}, ...node }))],
    edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when: when ?? "success" })),
    ...extra,
  };
}

const answer = (body: string, type = "application/json"): EgressResponse => ({
  status: 200,
  headers: { "content-type": type },
  body: Buffer.from(body),
  truncated: false,
  address: "203.0.113.1",
});

/** A GitHub tracker listing `numbers` (30 to a page) of `project`; `gate` holds every list request until it resolves. */
function tracker(project: string, numbers: number[], options: { gate?: () => Promise<void>; title?: (number: number) => string } = {}): EgressSender {
  return async (request) => {
    await options.gate?.();
    const page = Number(request.url.searchParams.get("page") ?? "1");
    const slice = numbers.slice((page - 1) * 30, page * 30).map((number) => ({
      number,
      title: options.title?.(number) ?? `Issue ${number}`,
      body: "",
      html_url: `https://github.com/${project}/issues/${number}`,
      labels: [],
      state: "open",
      user: { login: "octo" },
    }));
    return answer(JSON.stringify(slice));
  };
}

/** find, then a person is asked: the run stays open, holding what it found. */
const queue = (project: string, skip: Json): Json =>
  definition(
    [
      { id: "find", type: "issue.find", config: { connection: "github", project, skip } },
      { id: "hold", type: "approval", config: { title: "Hold", message: "{{ subject.key }}", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] } },
      { id: "idle", type: "notify", config: { title: "Nothing" } },
    ],
    [["start", "find"], ["find", "hold", "found"], ["find", "idle", "none"]],
  );

const findOf = async (h: Harness, runId: string): Promise<Json> => ((await h.steps(runId)).get("find")?.output ?? {}) as Json;

/** A project name of its own per test: the runs of every test share one database. */
const project = (): string => `acme/app-${randomUUID().slice(0, 8)}`;

describe("[TC-PDFLOW-424] two runs racing for one issue under a hold rule, on PostgreSQL", () => {
  it("takes the issue's advisory lock and lets exactly one run have it; the other goes on to the next issue", async () => {
    const repo = project();
    // Both finds wait at the tracker until both have asked, then take their issue at the same moment.
    let asked = 0;
    let open!: () => void;
    const both = new Promise<void>((resolve) => {
      open = resolve;
    });
    const h = await harness(tracker(repo, [1, 2], {
      gate: async () => {
        asked += 1;
        if (asked === 2) open();
        await both;
      },
    }));
    const workflow = await h.service.create(ORG, OWNER, queue(repo, { held: "workflow" }));
    const first = await h.service.runManual(ORG, workflow.id, OWNER, {});
    const second = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    await h.settle();
    const outputs = [await findOf(h, first.id), await findOf(h, second.id)];
    for (const output of outputs) expect(output.found, JSON.stringify(output)).toBe(true);
    expect(outputs.map((output) => output.key).sort()).toEqual([`${repo}#1`, `${repo}#2`]);
    // The one that lost says why it passed the first issue over.
    expect(outputs.find((output) => output.key === `${repo}#2`)).toMatchObject({ skipped: { reasons: { held: 1 } } });
    expect([(await h.run(first.id)).subjectKey, (await h.run(second.id)).subjectKey].sort()).toEqual([`${repo}#1`, `${repo}#2`]);
  });
});

describe("[TC-PDFLOW-425] a step's output that carries a NUL is stored on PostgreSQL", () => {
  it("keeps an HTTP answer whose JSON and whose text hold a NUL, and the step succeeds", async () => {
    const h = await harness(async (request) =>
      request.url.pathname === "/json"
        ? answer(JSON.stringify({ title: "a\u0000b", list: ["x\u0000"], "k\u0000": 1 }))
        : answer("before\u0000after", "text/plain"));
    const workflow = await h.service.create(ORG, OWNER, definition(
      [
        { id: "json", type: "http.request", config: { connection: "service", method: "GET", path: "/json" } },
        { id: "text", type: "http.request", config: { connection: "service", method: "GET", path: "/text" } },
      ],
      [["start", "json"], ["json", "text"]],
    ));
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    await h.settle();
    const steps = await h.steps(run.id);
    expect(steps.get("json"), JSON.stringify(steps.get("json")?.output)).toMatchObject({ status: "succeeded" });
    expect(steps.get("text"), JSON.stringify(steps.get("text")?.output)).toMatchObject({ status: "succeeded" });
    // Replaced, in values and in keys, as the column stores every output (`WELL_FORMED_JSON`).
    expect(JSON.stringify(steps.get("json")?.output)).not.toContain("\\u0000");
    expect(((steps.get("json")?.output as Json).result as Json | undefined)?.json ?? (steps.get("json")?.output as Json).json).toEqual({ title: "a\ufffdb", list: ["x\ufffd"], "k\ufffd": 1 });
    expect((steps.get("text")?.output as Json).text).toBe("beforeafter");
    expect((await h.run(run.id)).status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-426] a step's output with an emoji at a cut is stored on PostgreSQL", () => {
  it("cuts a long HTTP text and a long issue title on whole characters, and both are stored", async () => {
    const repo = project();
    const long = `${"x".repeat(HTTP_TEXT_KEPT - 1)}\u{1F600}\u{1F600}tail`;
    const title = `${"t".repeat(ISSUE_FIELD_MAX.title - 1)}\u{1F680}\u{1F680}`;
    const issues = tracker(repo, [7], { title: () => title });
    const h = await harness(async (request) => (request.url.hostname === "service.example" ? answer(long, "text/plain") : issues(request)));
    const workflow = await h.service.create(ORG, OWNER, definition(
      [
        { id: "text", type: "http.request", config: { connection: "service", method: "GET", path: "/long" } },
        { id: "find", type: "issue.find", config: { connection: "github", project: repo } },
      ],
      [["start", "text"], ["text", "find"]],
    ));
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    await h.settle();
    const steps = await h.steps(run.id);
    const text = steps.get("text")?.output as Json;
    expect(steps.get("text")?.status).toBe("succeeded");
    expect(text.truncated).toBe(true);
    expect(text.text).toBe(`${"x".repeat(HTTP_TEXT_KEPT - 1)}\u{1F600}`);
    const found = steps.get("find")?.output as Json;
    expect(steps.get("find")?.status, JSON.stringify(found)).toBe("succeeded");
    expect(String(found.title)).not.toMatch(LONE_SURROGATE);
    expect(String(found.title).startsWith("t".repeat(ISSUE_FIELD_MAX.title - 1))).toBe(true);
  });
});

describe("[TC-PDFLOW-427] an open dry run holds no issue from a real run, on PostgreSQL", () => {
  it("lets a real run take the issue an open dry run found, and holds a dry run's find as a real run would", async () => {
    const repo = project();
    const h = await harness(tracker(repo, [1, 2]));
    const workflow = await h.service.create(ORG, OWNER, queue(repo, { held: "workflow" }));
    const dry = await h.service.runManual(ORG, workflow.id, OWNER, {}, { dryRun: true });
    await h.drain();
    await h.settle();
    expect(await findOf(h, dry.id)).toMatchObject({ found: true, key: `${repo}#1` });
    const real = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    await h.settle();
    expect(await findOf(h, real.id)).toMatchObject({ found: true, key: `${repo}#1` });
    expect((await findOf(h, real.id)).skipped).toBeUndefined();
    const later = await h.service.runManual(ORG, workflow.id, OWNER, {}, { dryRun: true });
    await h.drain();
    await h.settle();
    expect(await findOf(h, later.id)).toMatchObject({ found: true, key: `${repo}#2`, skipped: { reasons: { held: 1 } } });
  });
});

describe("[TC-PDFLOW-428] dry runs are no attempt, no cool-down and no outcome, on PostgreSQL", () => {
  it("leaves the issue to a real run after three ended dry runs, and keeps dry runs out of the counts and the runs about the issue", async () => {
    const repo = project();
    const h = await harness(tracker(repo, [1, 2]));
    const workflow = await h.service.create(ORG, OWNER, queue(repo, { held: "workflow", maxAttempts: 2, cooldownMinutes: 30 }));
    const dry: string[] = [];
    for (let round = 0; round < 3; round++) {
      const run = await h.service.runManual(ORG, workflow.id, OWNER, {}, { dryRun: true });
      await h.drain();
      await h.settle();
      expect(await findOf(h, run.id)).toMatchObject({ found: true, key: `${repo}#1` });
      await h.service.cancelRun(ORG, run.id, OWNER);
      await h.drain();
      dry.push(run.id);
    }
    const real = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    await h.settle();
    expect(await findOf(h, real.id)).toMatchObject({ found: true, key: `${repo}#1` });
    expect((await findOf(h, real.id)).skipped).toBeUndefined();
    const summary = (await h.service.list(ORG)).find((entry) => entry.id === workflow.id);
    expect(summary?.outcomes7d).toEqual({ succeeded: 0, failed: 0, cancelled: 0, handedOver: 0 });
    expect(summary?.lastRun?.id).toBe(real.id);
    expect((await h.service.listRuns(ORG, { subject: `${repo}#1` })).map((run) => run.id)).toEqual([real.id]);
    expect((await h.service.listRuns(ORG, { subject: `${repo}#1`, includeDry: true })).map((run) => run.id).sort()).toEqual([...dry, real.id].sort());
  });
});

/** A workflow a webhook starts, whose one step asks a service; with its token. */
async function hooked(h: Harness): Promise<string> {
  const flow = definition([{ id: "said", type: "http.request", config: { connection: "service", method: "GET", path: "/ok" } }], [["start", "said"]]);
  (flow.nodes as Json[])[0] = { id: "start", type: "trigger.webhook", config: {}, position: { x: 0, y: 0 } };
  const workflow = await h.service.create(ORG, OWNER, flow);
  return (await h.service.rotateWebhook(ORG, workflow.id, OWNER)).token;
}

describe("[TC-PDFLOW-431] a webhook whose body carries a NUL starts its run on PostgreSQL", () => {
  it("records the run with the NUL replaced, as JSON and as text", async () => {
    const h = await harness(async () => answer("{}"));
    const token = await hooked(h);
    const json = await h.service.receiveWebhook(token, new Headers(), JSON.stringify({ title: "a\u0000b", "k\u0000": ["x\u0000"] }), async () => true);
    const text = await h.service.receiveWebhook(token, new Headers(), "plain\u0000text", async () => true);
    await h.drain();
    await h.settle();
    expect((await h.run(json.run.id)).triggerData?.body).toEqual({ title: "a\ufffdb", "k\ufffd": ["x\ufffd"] });
    expect((await h.run(text.run.id)).triggerData?.body).toEqual({ text: "plain\ufffdtext" });
    // Recorded, and waiting for a person to let it start, as every webhook run that asks a service does.
    expect((await h.run(json.run.id)).status).toBe("pending");
    expect((await h.run(text.run.id)).status).toBe("pending");
  });
});

describe("[TC-PDFLOW-432] a webhook whose body carries a lone surrogate starts its run on PostgreSQL", () => {
  it("records the run with the half character replaced", async () => {
    const h = await harness(async () => answer("{}"));
    const token = await hooked(h);
    // An escaped high surrogate with no low one after it: JSON.parse makes it a lone surrogate.
    const { run } = await h.service.receiveWebhook(token, new Headers(), '{"title":"a\\ud83db","tail":"\\ude00"}', async () => true);
    await h.drain();
    await h.settle();
    const body = (await h.run(run.id)).triggerData?.body as Json;
    expect(body).toEqual({ title: "a\ufffdb", tail: "\ufffd" });
    expect(JSON.stringify(body)).not.toMatch(LONE_SURROGATE);
    expect((await h.run(run.id)).status).toBe("pending");
  });
});
