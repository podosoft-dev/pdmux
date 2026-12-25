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
import { DataSource, In, type DataSourceOptions } from "typeorm";
import { cleanRunTags, WORKFLOW_JSON_DEPTH, WORKFLOW_SCHEMA } from "@pdmux/core";
import type { MuxSession } from "@pdmux/protocol";
import type { AuditEntry } from "../src/audit/audit-events";
import { AuditService } from "../src/audit/audit.service";
import { AutomationSlot } from "../src/automation/automation-slot.entity";
import { AutomationSlots } from "../src/automation/automation-slots";
import { claimAuditMetadata } from "../src/claims/claim-audit";
import { localClaimAudit } from "../src/claims/claims-local";
import { ClaimsService, type ClaimView } from "../src/claims/claims.service";
import { WorkClaim } from "../src/claims/work-claim.entity";
import { AppException } from "../src/common/app-exception";
import { AiProgram } from "../src/ai-programs/ai-program.entity";
import { AiProgramsService } from "../src/ai-programs/ai-programs.service";
import { AgentToken } from "../src/agents/agent-token.entity";
import { AgentTokensService } from "../src/agents/agent-tokens.service";
import { HttpConnection } from "../src/http-connections/http-connection.entity";
import { HttpConnectionsService } from "../src/http-connections/http-connections.service";
import { IntegrationConnection } from "../src/integrations/integration-connection.entity";
import { CloudflareClient } from "../src/integrations/cloudflare.client";
import { ExposureNames } from "../src/integrations/exposure-names";
import { CloudflareService } from "../src/integrations/cloudflare.service";
import { HostConnector } from "../src/integrations/host-connector.entity";
import { ServiceExposure } from "../src/integrations/service-exposure.entity";
import { UserMcpKey } from "../src/mcp/user-mcp-key.entity";
import { UserMcpKeysService } from "../src/mcp/user-mcp-keys.service";
import { PrefsService } from "../src/prefs/prefs.service";
import { HostMcpKey } from "../src/mcp/host-mcp-key.entity";
import { HostMcpKeysService } from "../src/mcp/host-mcp-keys.service";
import { HostVm } from "../src/vm/host-vm.entity";
import { VmProvider } from "../src/vm/vm-provider.entity";
import { VmProvidersService } from "../src/vm/vm-providers.service";
import { dto } from "../src/common/dto";
import { CreateHostDto } from "../src/hosts/dto/create-host.dto";
import { UpdateHostDto } from "../src/hosts/dto/update-host.dto";
import { CreateHostGitRootDto } from "../src/hosts/dto/host-git-root.dto";
import { CreateHostServiceDto } from "../src/hosts/dto/host-service.dto";
import { HostGitRootsService } from "../src/hosts/host-git-roots.service";
import { HostServicesService } from "../src/hosts/host-services.service";
import { FileTransferEntry } from "../src/file-transfers/file-transfer.entity";
import { UserHostPref } from "../src/prefs/user-host-pref.entity";
import { UserLayout } from "../src/prefs/user-layout.entity";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { FLEET_SETTING_DEFAULTS } from "../src/fleet/fleet-settings";
import { Host } from "../src/hosts/host.entity";
import type { EgressResponse, EgressSender } from "../src/http-connections/http-egress";
import type { ResolvedConnection } from "../src/http-connections/http-connections.service";
import { ISSUE_FIELD_MAX } from "../src/issue-trackers/issue-detail";
import { SQL } from "bun";
import { MemoryEventBus } from "@podosoft/podokit-runtime";
import { AgentIngestService } from "../src/agents/agent-ingest.service";
import { AgentRegistryService } from "../src/agents/agent-registry.service";
import { guardedAudit } from "../src/common/audit-text";
import { PdmuxNotices, type PdmuxNotice } from "../src/notifications/pdmux-notices";
import { SessionAutomationChoice } from "../src/automation/session-automation-choice.entity";
import { SessionAutomation } from "../src/automation/session-automation.entity";
import { SessionDispatch } from "../src/automation/session-dispatch.entity";
import { SessionDispatchService, type DispatchCaller } from "../src/automation/session-dispatch.service";
import type { SwitchCaller } from "../src/automation/session-switches";
import { FleetSetting } from "../src/fleet/fleet-setting.entity";
import { FleetSettingsService } from "../src/fleet/fleet-settings.service";
import { GitBlobBufferService } from "../src/git/git-blob-buffer.service";
import { GitDetailService } from "../src/git/git-detail.service";
import { GitIngestService } from "../src/git/git-ingest.service";
import { RepoCommit } from "../src/git/repo-commit.entity";
import { RepoRef } from "../src/git/repo-ref.entity";
import { Repo } from "../src/git/repo.entity";
import { HostGitRoot } from "../src/hosts/host-git-root.entity";
import { HostService } from "../src/hosts/host-service.entity";
import { HostsService } from "../src/hosts/hosts.service";
import { MetricsService } from "../src/metrics/metrics.service";
import { HostMetricSample } from "../src/metrics/host-metric-sample.entity";
import { NotifyService } from "../src/notify/notify-service";
import { HostEvents } from "../src/pdmux/host-events";
import { fakeAgentReleases } from "../src/testing/fake-agent-releases";
import { FakeStorage } from "../src/testing/fake-storage";
import { AddClaimLeases1792850000000 } from "../src/migrations/1792850000000-AddClaimLeases";
import { AddSessionNotes1792860000000 } from "../src/migrations/1792860000000-AddSessionNotes";
import { FakeHost } from "../src/workflows/agent-run.fixture";
import { AllowJobSlots1797400700000 } from "../src/migrations/1797400700000-AllowJobSlots";
import { KeepSessionNotes1797400600000 } from "../src/migrations/1797400600000-KeepSessionNotes";
import { WakeOnSessionNotes1797400900000 } from "../src/migrations/1797400900000-WakeOnSessionNotes";
import { AutomatedInputByDefault1797401000000 } from "../src/migrations/1797401000000-AutomatedInputByDefault";
import { KeepSessionCreationTime1797401100000 } from "../src/migrations/1797401100000-KeepSessionCreationTime";
import { KeepNoteSessionTimes1797402100000 } from "../src/migrations/1797402100000-KeepNoteSessionTimes";
import { AddRunStartNotice1797401300000 } from "../src/migrations/1797401300000-AddRunStartNotice";
import { SessionNote, SessionNoteMute } from "../src/notes/session-note.entity";
import { noteLockKey, SessionNotesService, type NoteSender, type NoteSessionRef } from "../src/notes/session-notes.service";
import { FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, WorkflowEngine, type EngineDependencies } from "../src/workflows/workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "../src/workflows/workflow.entity";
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

/** A database of its own, made from the product's migrations, as a server's is. */
async function newMigrated(prefix: string): Promise<DataSource> {
  const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
  const name = `${prefix}_${randomUUID().replaceAll("-", "")}`;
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
}

/** One database for the whole file. */
let database: Promise<DataSource> | null = null;
function migrated(): Promise<DataSource> {
  database ??= newMigrated("pdmux_engine");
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
async function harness(send: EgressSender, overrides: Partial<EngineDependencies> = {}): Promise<Harness> {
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
    notifyMemory: db.getRepository(WorkflowNotifyMemory),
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
    patterns: { test: unused, exec: unused, matches: unused, close: async () => undefined, stats: () => ({ started: 0, ended: 0, alive: 0, waiting: 0 }) },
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
    ...overrides,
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
function tracker(project: string, numbers: number[], options: { gate?: () => Promise<void>; title?: (number: number) => string; updated?: (number: number) => number } = {}): EgressSender {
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
      ...(options.updated ? { updated_at: new Date(options.updated(number)).toISOString() } : {}),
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

describe("[TC-PDFLOW-800] two runs racing for an issue whose tries are counted again, on PostgreSQL", () => {
  it("[TC-PDFLOW-800] gives the issue to one run, and the mark that starts the count again to that run alone", async () => {
    const repo = project();
    let asked = 0;
    let updated = 0;
    let open!: () => void;
    const both = new Promise<void>((resolve) => {
      open = resolve;
    });
    const h = await harness(tracker(repo, [1], {
      updated: () => updated,
      // The first run asks alone; the two after it wait for each other, then take the issue at the same moment.
      gate: async () => {
        asked += 1;
        if (asked === 1) return;
        if (asked === 3) open();
        await both;
      },
    }));
    const workflow = await h.service.create(ORG, OWNER, queue(repo, { held: "workflow", maxAttempts: 1, resetOnChange: true }));
    const tried = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.settle();
    expect(await findOf(h, tried.id)).toMatchObject({ found: true, key: `${repo}#1` });
    await h.service.cancelRun(ORG, tried.id, OWNER);
    await h.settle();
    h.clock.now += 10 * 60_000;
    updated = h.clock.now;
    h.clock.now += 60_000;

    const first = await h.service.runManual(ORG, workflow.id, OWNER, {});
    const second = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    await h.settle();
    const outputs = [await findOf(h, first.id), await findOf(h, second.id)];
    const taken = outputs.filter((output) => output.found === true);
    expect(taken, JSON.stringify(outputs)).toHaveLength(1);
    expect(taken[0]).toMatchObject({ key: `${repo}#1`, attemptsReset: true });
    expect(outputs.find((output) => output.found === false)).toMatchObject({ skipped: { reasons: { held: 1 } } });
    const runs = [await h.run(first.id), await h.run(second.id)];
    expect(runs.map((run) => [run.subjectKey, run.subjectReset]).sort()).toEqual([[null, false], [`${repo}#1`, true]].sort());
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
    expect(summary?.outcomes).toEqual({ days: 7, succeeded: 0, failed: 0, cancelled: 0, handedOver: 0, medianDurationMs: null });
    expect(summary?.lastRun?.id).toBe(real.id);
    expect((await h.service.listRuns(ORG, { subject: `${repo}#1` })).map((run) => run.id)).toEqual([real.id]);
    expect((await h.service.listRuns(ORG, { subject: `${repo}#1`, includeDry: true })).map((run) => run.id).sort()).toEqual([...dry, real.id].sort());
  });
});

/** A workflow a webhook starts, whose one step asks a service; with its token. */
describe("[TC-PDFLOW-622] the median duration is worked out in PostgreSQL as by hand, for an odd and an even count", () => {
  const ended = (workflowId: string, version: WorkflowVersion, startedAt: number, ms: number, extra: Partial<WorkflowRun> = {}): WorkflowRun => Object.assign(new WorkflowRun(), {
    id: randomUUID(), organizationId: ORG, workflowId, versionId: version.id, version: version.version, ownerId: OWNER.id, ownerName: "Owner", ownerTier: null,
    trigger: "schedule", deliveryId: null, status: "succeeded", revision: 3, inputs: {}, definition: null, changes: null, triggerData: null, code: null, message: null,
    startedById: null, startedByName: null, startedViaKeyId: null, continuedFromRunId: null, continuedFromNodeId: null, subjectKey: null, subjectUrl: null,
    cleanupStatus: "none", cleanupDeadlineAt: null, dryRun: false, checkOnly: false, subjectReset: false,
    createdAt: new Date(startedAt), startedAt: new Date(startedAt), finishedAt: new Date(startedAt + ms), updatedAt: new Date(startedAt + ms),
  }, extra) as WorkflowRun;

  it("takes the middle of three, the mean of the middle two of four, per workflow, leaving out cancelled, dry and check-only runs", async () => {
    const h = await harness(tracker(project(), []));
    const plain = (name: string): Json => definition([{ id: "look", type: "condition", config: { left: "a", op: "exists" } }], [["start", "look"]], { name });
    const a = await h.service.create(ORG, OWNER, plain(`median-a-${randomUUID().slice(0, 8)}`));
    const b = await h.service.create(ORG, OWNER, plain(`median-b-${randomUUID().slice(0, 8)}`));
    const versions = h.db.getRepository(WorkflowVersion);
    const [va, vb] = [await versions.findOneByOrFail({ workflowId: a.id }), await versions.findOneByOrFail({ workflowId: b.id })];
    const at = h.clock.now - 2 * 60 * 60_000;
    const runs = h.db.getRepository(WorkflowRun);
    // Durations with milliseconds in them, so a cut to whole seconds anywhere would show.
    await runs.save([
      ended(a.id, va, at, 10_250),
      ended(a.id, va, at, 1_000_000, { status: "failed" }),
      // No recorded start: measured from its creation, which is `at` here as well.
      ended(a.id, va, at, 30_125, { status: "handed-over", startedAt: null }),
      ended(a.id, va, at, 9_000_000, { status: "cancelled" }),
      ended(a.id, va, at, 9_000_000, { dryRun: true }),
      ended(a.id, va, at, 9_000_000, { checkOnly: true }),
      ended(b.id, vb, at, 7_000),
    ]);
    const median = async (id: string) => (await h.service.list(ORG)).find((entry) => entry.id === id)!.outcomes;
    // By hand: 10.250 s, 30.125 s, 1000 s; the middle one is 30.125 s.
    expect(await median(a.id)).toMatchObject({ succeeded: 1, failed: 1, handedOver: 1, cancelled: 1, medianDurationMs: 30_125 });
    expect((await median(b.id)).medianDurationMs).toBe(7_000);
    await runs.save(ended(a.id, va, at, 20_500));
    // By hand: 10.250, 20.500, 30.125, 1000 s; the middle two are 20.500 and 30.125, their mean 25.3125 s, rounded to 25 313 ms.
    expect((await median(a.id)).medianDurationMs).toBe(25_313);
    expect((await median(b.id)).medianDurationMs).toBe(7_000);
  });
});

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


// ---------------------------------------------------------------------------------------------------------------------
// The rest of the database: text that comes from outside the product (a host's agent, a hook, a chat) and text a cut
// of ours splits. PostgreSQL refuses a NUL in a text column and a lone surrogate in `jsonb`; SQLite accepts both.
// ---------------------------------------------------------------------------------------------------------------------

const NUL_CHAR = "\u0000";
const GUID = "11111111-1111-4111-8111-111111111111";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const BAD = (word: string): string => `${word[0]}${NUL_CHAR}${word.slice(1)}`;
const SURROGATE = (word: string): string => `${word[0]}\ud800${word.slice(1)}`;
const CLEAN = (word: string): string => `${word[0]}\ufffd${word.slice(1)}`;
const clean = (value: unknown): boolean => !/\u0000/.test(JSON.stringify(value)) && !LONE_SURROGATE.test(JSON.stringify(value));

async function frames() {
  const db = await migrated();
  const settings = new FleetSettingsService(db.getRepository(FleetSetting));
  const hosts = new HostsService(db.getRepository(Host), db.getRepository(HostService), db.getRepository(HostGitRoot), settings, fakeAgentReleases(), db);
  const git = new GitIngestService(db.getRepository(Repo), db.getRepository(RepoRef), db.getRepository(RepoCommit), new GitDetailService(new FakeStorage().asStorage()), new GitBlobBufferService());
  const ingest = new AgentIngestService(
    hosts, new MetricsService(db.getRepository(HostMetricSample)), git, settings, new HostEvents(new MemoryEventBus()), new AgentRegistryService(),
    { ackRepoPaths: async () => 0, ackAllRepos: async () => 0 } as never, { settle: () => 0 } as never, { settle: () => 0 } as never,
  );
  const host = await hosts.create(`personal:${randomUUID().slice(0, 8)}`, { label: `h-${randomUUID().slice(0, 8)}` });
  return { db, hosts, ingest, host };
}

describe("[TC-PDFLOW-446] an approver's name cut at 255 units keeps a whole character in the lease's grants, on PostgreSQL", () => {
  it("stores the grants of a name that has an emoji at the cut", async () => {
    const db = await migrated();
    const { host } = await frames();
    const slots = new AutomationSlots(db, db.getRepository(AutomationSlot), () => Date.now(), () => undefined);
    const holderId = randomUUID();
    expect(await slots.claim([{ resource: `host:${host.id}:session:${randomUUID()}`, organizationId: host.organizationId, hostId: host.id, kind: "lease", holderId, ownerId: "u", expiresAt: new Date(Date.now() + 60_000) }])).toBe(true);
    const name = `${"x".repeat(254)}\u{1F600}tail`;
    const result = await slots.attachGrants(holderId, { runId: randomUUID(), names: ["Bash"], by: { id: "approver", name } });
    expect(result.ok).toBe(true);
    const stored = await slots.byHolder(holderId, "lease");
    const kept = stored?.grants?.by[0]?.name ?? "";
    // 255 characters, the emoji whole: a cut by UTF-16 unit would have left half of it.
    expect(kept).toBe(`${"x".repeat(254)}\u{1F600}`);
    expect(JSON.stringify(stored?.grants)).not.toMatch(LONE_SURROGATE);
  });
});

describe("[TC-PDFLOW-447] a host's agent frames with a NUL or a lone surrogate are stored, on PostgreSQL", () => {
  it("stores a heartbeat, a hello and an update status, cleaned", async () => {
    const { db, ingest, host } = await frames();
    const heartbeat = (word: (w: string) => string): unknown => ({ type: "heartbeat", heartbeat: { ts: 1_700_000_000, resource: { cpuPct: 1 },
      sessions: [{ name: word("main"), backend: "tmux", tmuxId: "$1", attached: 1, windows: 1, activity: { state: "waiting", source: "hook", ask: { kind: "tool", text: word("run it"), questions: [{ text: word("Q"), options: [{ label: word("L") }] }] } } }],
      usage: [{ provider: "claude", account: word("me"), processes: 1, ts: 1, windows: [] }], diagnostics: [{ level: "warn", code: "X", message: word("diag") }],
      cloudflared: { state: "failed", version: word("1.0"), errorCode: "E" }, hookState: { checkedAt: 1, programs: [{ id: "claude", state: word("installed"), version: "2" }] } } });
    for (const word of [BAD, SURROGATE]) expect((await ingest.handle(host.id, heartbeat(word))).ok).toBe(true);
    const row = await db.getRepository(Host).findOneOrFail({ where: { id: host.id } });
    expect(JSON.stringify(row.lastHeartbeat)).toContain("\ufffd");
    expect(clean(row.lastHeartbeat) && clean(row.hookState)).toBe(true);
    const hello = (word: (w: string) => string): unknown => ({ type: "hello", hello: { protocolVersion: 1, agentVersion: word("0.1.47"), hostname: "h", address: word("10.0.0.1"), os: word("linux"), arch: word("amd64"), capabilities: ["metrics"],
      connectors: { cloudflared: false }, terminal: { nativeSessions: false, screenProtocol: 0 }, aiPrograms: { checkedAt: 1, programs: [{ id: word("claude"), version: word("1.0"), models: [word("opus")] }] } } });
    for (const word of [BAD, SURROGATE]) expect((await ingest.handle(host.id, hello(word))).ok).toBe(true);
    const hello1 = await db.getRepository(Host).findOneOrFail({ where: { id: host.id } });
    expect([hello1.agentVersion, hello1.os, hello1.arch, hello1.agentAddress]).toEqual([CLEAN("0.1.47"), CLEAN("linux"), CLEAN("amd64"), CLEAN("10.0.0.1")]);
    expect(clean(hello1.aiPrograms)).toBe(true);
    for (const word of [BAD, SURROGATE]) {
      const update = { type: "updateStatus", update: { commandId: GUID, phase: "failed", progressPct: 5, currentVersion: word("0.1.46"), targetVersion: word("0.1.47"), code: word("C"), message: word("msg"), shellPanes: 0, sessionPanes: 0 } };
      expect((await ingest.handle(host.id, update)).ok).toBe(true);
    }
    expect(clean((await db.getRepository(Host).findOneOrFail({ where: { id: host.id } })).lastUpdate)).toBe(true);
  });
});

describe("[TC-PDFLOW-448] a repository frame with a NUL in its text is stored, not dropped, on PostgreSQL", () => {
  it("stores the checkout, its refs and its commits, cleaned", async () => {
    const { db, ingest, host } = await frames();
    const frame = (word: (w: string) => string): unknown => ({ type: "repos", ts: 1_700_000_000, repos: [{ path: `/srv/${word("repo")}`, name: word("repo"), ts: 1_700_000_000,
      head: { branch: word("main"), sha: SHA_A, detached: false, upstream: null }, refs: [{ name: word("main"), kind: "local", sha: SHA_A, upstream: word("origin/main") }],
      commits: [{ sha: SHA_A, parents: [SHA_B], refs: [word("HEAD -> main")], author: word("Ann"), date: 1_700_000_000, subject: word("subject") }] }] });
    expect((await ingest.handle(host.id, frame(BAD))).ok).toBe(true);
    const repo = await db.getRepository(Repo).findOneOrFail({ where: { hostId: host.id } });
    expect([repo.path, repo.name, repo.headBranch]).toEqual([`/srv/${CLEAN("repo")}`, CLEAN("repo"), CLEAN("main")]);
    const commit = await db.getRepository(RepoCommit).findOneOrFail({ where: { repoId: repo.id } });
    expect([commit.author, commit.subject, commit.refs]).toEqual([CLEAN("Ann"), CLEAN("subject"), [CLEAN("HEAD -> main")]]);
    expect((await db.getRepository(RepoRef).findOneOrFail({ where: { repoId: repo.id } })).name).toBe(CLEAN("main"));
    const remote = { type: "repos", ts: 1_700_000_001, repos: [{ path: `/srv/${BAD("repo")}`, name: "r", ts: 1_700_000_001, partial: true, remote: { checkedAt: 5, refs: [{ name: SURROGATE("main"), sha: SHA_A, kind: "branch" }], error: BAD("e") } }] };
    expect((await ingest.handle(host.id, remote)).ok).toBe(true);
    const after = await db.getRepository(Repo).findOneOrFail({ where: { id: repo.id } });
    expect(after.remoteError).toBe(CLEAN("e"));
    expect(clean(after.remoteRefs)).toBe(true);
  });
});

describe("[TC-PDFLOW-449] a session's dispatch answer with a NUL or a lone surrogate is stored and its work claim refused, on PostgreSQL", () => {
  it("settles a dispatch with an agent's code, message, lines and activity", async () => {
    const { db, host } = await frames();
    const ORG_D = host.organizationId;
    const clock = { now: Date.now() };
    const service = new SessionDispatchService(
      { dispatches: db.getRepository(SessionDispatch), choices: db.getRepository(SessionAutomationChoice), automations: db.getRepository(SessionAutomation) },
      new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now),
      { async get() { return { id: host.id, organizationId: ORG_D, enabled: true, agentVersion: "0.1.47" } as Host; } },
      { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: false }) },
      { isConnected: () => true, isReady: () => true, terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: true }), sendToHost: () => true },
      { async enqueue() {} },
      async () => true,
      () => clock.now,
    );
    const caller: DispatchCaller & SwitchCaller = { id: "u", name: "Owner", via: "web", by: "person" };
    const target = { backend: "native" as const, sessionKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    await service.setEnabled(ORG_D, host.id, target, true, caller);
    for (const word of [BAD, SURROGATE]) {
      const row = await service.submit({ organizationId: ORG_D, hostId: host.id, target, action: "screen", request: {}, caller: { ...caller, id: "reader" } });
      await db.getRepository(SessionDispatch).update({ id: row.id }, { status: "sent" });
      await service.settle(host.id, { commandId: row.id, code: "OK", message: word("message"), lines: [word("line")], activity: { state: word("idle"), source: "hook" } } as never);
      const stored = await db.getRepository(SessionDispatch).findOneOrFail({ where: { id: row.id } });
      expect(stored.status).not.toBe("sent");
      expect([stored.message, stored.lines, stored.activity?.state]).toEqual([CLEAN("message"), [CLEAN("line")], CLEAN("idle")]);
    }
    // A request a workflow built from an issue's text is cleaned; what a person typed is refused (TC-PDHOST-064).
    const sent = await service.submit({ organizationId: ORG_D, hostId: host.id, target, action: "send", request: { text: BAD("text"), submit: true }, caller: { ...caller, via: "flow" } });
    expect(clean((await db.getRepository(SessionDispatch).findOneOrFail({ where: { id: sent.id } })).request)).toBe(true);
  });

  it("refuses a claim whose repository, issue, branch or path a session worded with a NUL or a lone surrogate, 400 by the claim rule, and stores no row", async () => {
    const { db, host } = await frames();
    const ref = { hostId: host.id, backend: "native" as const, sessionKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    const claims = new ClaimsService(db.getRepository(WorkClaim), { get: async () => ({ id: host.id, label: "l", lastHeartbeat: { sessions: [{ name: "s", backend: "native", sessionId: ref.sessionKey, attached: 0, windows: 0 }] } }), labels: async () => new Map() } as never, { publishClaimsChanged() {} }, null);
    const plain = { repo: "acme/app", branch: "fix/branch", issue: "acme/app#5", paths: ["src/**"], stage: "implement" };
    // A claim's issue and branch are keys other claims are matched against: a cleaned key would match nothing real, so the
    // claim rule refuses the raw text and the caller fixes it. The database never sees the character.
    for (const word of [BAD, SURROGATE]) {
      for (const [field, value, code] of [
        ["repo", word("acme/app"), "CLAIM_REPO_INVALID"],
        ["issue", word("issue"), "CLAIM_ISSUE_INVALID"],
        ["branch", word("branch"), "CLAIM_BRANCH_INVALID"],
        ["paths", [`src/${word("dir")}`], "CLAIM_PATH_INVALID"],
      ] as const) {
        const refusal = await refused(claims.set(host.organizationId, ref, { ...plain, [field]: value } as never));
        expect([field, refusal.statusCode, refusal.code]).toEqual([field, 400, code]);
        expect(await db.getRepository(WorkClaim).count({ where: { hostId: host.id } })).toBe(0);
      }
    }
    // The same claim with plain words is stored: the refusals above are the rule's, not a claim the setup could not make.
    await claims.set(host.organizationId, ref, plain as never);
    const row = await db.getRepository(WorkClaim).findOneOrFail({ where: { hostId: host.id } });
    expect([row.branch, row.issue, row.paths]).toEqual([plain.branch, plain.issue, plain.paths]);
  });
});

describe("[TC-PDFLOW-450] an audit entry and a notification with a NUL are stored, not lost or failed, on PostgreSQL", () => {
  it("writes the audit entry and the delivery", async () => {
    const db = await migrated();
    const name = (db.options as { database?: string }).database;
    const sql = new SQL(`postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@127.0.0.1:${process.env.POSTGRES_PORT}/${name}`);
    const audit = guardedAudit(new AuditService(sql, { dialect: "postgres", enabled: () => true, logger: { warn: () => {} } } as never));
    const action = `probe.${randomUUID()}`;
    await audit.record({ action, actorName: BAD("Ann"), targetLabel: BAD("label"), metadata: { note: SURROGATE("note"), nul: BAD("nul") } });
    const [entry] = await sql`SELECT "actorName", "targetLabel", metadata FROM audit_logs WHERE action = ${action}`;
    expect(entry?.actorName).toBe(CLEAN("Ann"));
    expect(entry?.metadata).toEqual({ note: CLEAN("note"), nul: CLEAN("nul") });
    const notify = new NotifyService({ sql: sql as never, provider: "postgres", jobs: () => null, env: { NOTIFY_LINK_ORIGIN: "https://app.example" }, logger: { warn: () => {} }, audit: () => {}, channels: { webhook: { send: async () => {} } } as never } as never);
    const target = await notify.createTarget({ name: `t-${randomUUID().slice(0, 8)}`, channel: "webhook", settings: { url: "https://hook.example/x" }, secrets: {}, enabled: true } as never, null);
    // What app code sends goes through the notices: that is where outside text is cut and cleaned.
    let deliveryIds: string[] = [];
    const notices = new PdmuxNotices(async (request) => { deliveryIds = (await notify.notify({ ...request, targets: [target.name] })).deliveryIds; }, () => "https://app.example");
    await notices.emit({ event: "probe.nul", title: BAD("title"), message: BAD("message"), localized: { en: { title: BAD("title"), message: BAD("message") }, ko: { title: BAD("title"), message: BAD("message") } }, dedupeKey: BAD("key") } as unknown as PdmuxNotice);
    expect(deliveryIds).toHaveLength(1);
    const [delivery] = await sql`SELECT title, "dedupeKey" FROM notify_deliveries WHERE id = ${deliveryIds[0]}`;
    // The notice cut drops a NUL (the shared cut), so a title and a key lose it; nothing else is lost.
    expect([delivery?.title, delivery?.dedupeKey]).toEqual(["title", "key"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Text a person types is refused, never changed and never a 500; machine state is cleaned.
// ---------------------------------------------------------------------------------------------------------------------

async function refused(promise: Promise<unknown>): Promise<AppException> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error("The write was accepted");
}

describe("[TC-PDHOST-056] typed text with a NUL or a lone surrogate is answered 400 TEXT_NOT_STORABLE on PostgreSQL, and nothing is stored", () => {
  it("refuses it in a host, a service, a git root and a workflow, after the route's own checks let it through", async () => {
    const { db, hosts, host } = await frames();
    const services = new HostServicesService(db.getRepository(HostService), hosts);
    const roots = new HostGitRootsService(db.getRepository(HostGitRoot), hosts);
    const h = await harness(async () => answer("{}"));
    const org = host.organizationId;
    for (const bad of [BAD("typed"), SURROGATE("typed")]) {
      const gate = async (promise: Promise<unknown>): Promise<void> => {
        const refusal = await refused(promise);
        expect([refusal.code, refusal.statusCode]).toEqual(["TEXT_NOT_STORABLE", 400]);
      };
      const label = `h-${randomUUID().slice(0, 8)}`;
      await gate(hosts.create(org, dto(CreateHostDto, { label: bad })));
      await gate(hosts.create(org, dto(CreateHostDto, { label, address: bad })));
      await gate(hosts.create(org, dto(CreateHostDto, { label, description: bad })));
      await gate(hosts.create(org, dto(CreateHostDto, { label, tags: [bad] })));
      await gate(hosts.update(org, host.id, dto(UpdateHostDto, { label: bad })));
      await gate(hosts.update(org, host.id, dto(UpdateHostDto, { description: bad })));
      await gate(services.create(org, host.id, dto(CreateHostServiceDto, { label: bad, port: 80 })));
      await gate(services.create(org, host.id, dto(CreateHostServiceDto, { label: "web", port: 80, path: `/${bad}` })));
      await gate(roots.create(org, host.id, dto(CreateHostGitRootDto, { path: `/${bad}` })));
      await gate(h.service.create(ORG, OWNER, definition([], [], { name: bad })));
      await gate(h.service.create(ORG, OWNER, definition([], [], { description: bad })));
      const flow = await h.service.create(ORG, OWNER, definition([], []));
      await gate(h.service.update(ORG, flow.id, OWNER, definition([], [], { name: bad })));
      await gate(h.service.runManual(ORG, flow.id, OWNER, {}, { subject: { key: bad, url: null } }));
      await gate(h.service.runManual(ORG, flow.id, OWNER, {}, { subject: { key: "OPS-1", url: `https://x.example/${bad}` } }));
    }
    expect((await hosts.get(org, host.id)).description).toBeNull();
    expect(await db.getRepository(HostService).countBy({ hostId: host.id })).toBe(0);
    expect(await db.getRepository(HostGitRoot).countBy({ hostId: host.id })).toBe(0);
  });
});

describe("[TC-PDFLOW-459] a run's starter name and subject with a NUL or a lone surrogate are stored cleaned, on PostgreSQL", () => {
  it("starts the run for a person whose name carries one", async () => {
    const h = await harness(async () => answer("{}"));
    const flow = await h.service.create(ORG, OWNER, definition([], []));
    const run = await h.service.runManual(ORG, flow.id, { ...OWNER, name: BAD("Ann") }, {});
    // The cut the run uses drops a NUL and replaces a lone surrogate.
    expect((await h.run(run.id)).startedByName).toBe("Ann");
    const other = await h.service.runManual(ORG, flow.id, { ...OWNER, name: SURROGATE("Bo") }, {});
    expect((await h.run(other.id)).startedByName).toBe(CLEAN("Bo"));
  });
});

describe("[TC-PDHOST-057] machine state and answers from outside are stored cleaned on PostgreSQL", () => {
  it("cleans a saved layout, a host's widgets, a transfer entry's modified time and a host's capabilities", async () => {
    const { db, host } = await frames();
    const layout = await db.getRepository(UserLayout).save(db.getRepository(UserLayout).create({
      userId: `u-${randomUUID().slice(0, 8)}`, name: `l-${randomUUID().slice(0, 8)}`, isDefault: false,
      payload: { label: "x", cells: [BAD("cell"), { note: SURROGATE("note") }], [BAD("key")]: 1 },
    }));
    const stored = await db.getRepository(UserLayout).findOneByOrFail({ id: layout.id });
    expect(stored.payload).toEqual({ label: "x", cells: [CLEAN("cell"), { note: CLEAN("note") }], [CLEAN("key")]: 1 });
    const pref = await db.getRepository(UserHostPref).save(db.getRepository(UserHostPref).create({ userId: "u", hostId: host.id, widgets: { [BAD("agents")]: BAD("on") } }));
    expect((await db.getRepository(UserHostPref).findOneByOrFail({ id: pref.id })).widgets).toEqual({ [CLEAN("agents")]: CLEAN("on") });
    const entry = await db.getRepository(FileTransferEntry).save(db.getRepository(FileTransferEntry).create({
      id: randomUUID(), transferId: randomUUID(), path: "a.txt", kind: "file", size: 1, offset: 0, fingerprint: "", modified: BAD("2026-12-14"), state: "pending", replace: false,
    }));
    expect((await db.getRepository(FileTransferEntry).findOneByOrFail({ id: entry.id })).modified).toBe(CLEAN("2026-12-14"));
    await db.getRepository(Host).update({ id: host.id }, { capabilities: [BAD("tmux"), SURROGATE("git")], connectorCapabilities: { [BAD("cloudflared")]: true } as never });
    const after = await db.getRepository(Host).findOneByOrFail({ id: host.id });
    expect(after.capabilities).toEqual([CLEAN("tmux"), CLEAN("git")]);
    expect(after.connectorCapabilities).toEqual({ [CLEAN("cloudflared")]: true } as never);
  });
});

const REFUSED = new Set(["TEXT_NOT_STORABLE", "AI_PROGRAM_INVALID", "CONNECTION_INVALID"]);

/** Every string field in turn carries `bad`: each write must be refused (a code of ours, never a database error), and none stored. */
async function eachRefused(fields: string[], make: (field: string, bad: string) => Promise<unknown>): Promise<void> {
  for (const f of [BAD, SURROGATE]) {
    for (const field of fields) {
      const refusal = await refused(make(field, f("v")));
      expect([field, refusal.statusCode, REFUSED.has(refusal.code)]).toEqual([field, 400, true]);
    }
  }
}

describe("[TC-PDHOST-059] an AI program with a NUL or a lone surrogate in a string is refused, not a 500, on PostgreSQL", () => {
  it("refuses every string field of the spec and stores nothing", async () => {
    const { db, host } = await frames();
    const ai = new AiProgramsService(db.getRepository(AiProgram));
    ai.setChangeListener(async () => undefined);
    const arrays = ["modelArgs", "effortArgs", "efforts", "models", "acceptEditsArgs", "planArgs", "bypassArgs", "planBypassArgs", "processNames", "listModels"];
    let n = 0;
    await eachRefused(["id", "label", "command", ...arrays, "readyPattern", "busyPattern", "waitingPattern", "promptPattern"], (field, bad) => {
      const spec: Record<string, unknown> = { id: `p${n++}`, label: "L", command: "cmd", [field]: arrays.includes(field) ? [bad] : bad };
      return ai.create(host.organizationId, spec as never);
    });
    expect(await ai.list(host.organizationId)).toEqual([]);
    const fine = await ai.create(host.organizationId, { id: "fine", label: "Caf\u00e9 \u{1F600}", command: "cmd" } as never);
    await refused(ai.update(host.organizationId, fine.id, { id: "fine", label: BAD("L"), command: "cmd" } as never));
    expect((await ai.list(host.organizationId))[0]?.spec.label).toBe("Caf\u00e9 \u{1F600}");
  });
});

describe("[TC-PDHOST-060] a VM provider with a NUL or a lone surrogate in a string is refused, not a 500, on PostgreSQL", () => {
  it("refuses every string field on create and on update, and stores nothing", async () => {
    const { db, host } = await frames();
    const vm = new VmProvidersService(db.getRepository(VmProvider), db.getRepository(HostVm), (() => ({ test: async () => undefined })) as never);
    const input = (over: Record<string, unknown>): never => ({ kind: "proxmox", name: `v-${randomUUID().slice(0, 8)}`, baseUrl: "https://pve.example:8006", tokenId: "root@pam!t", tokenSecret: "s", caCertificate: null, defaultNode: null, defaultTemplate: null, defaultStorage: null, defaultPool: null, vmidMin: 100, vmidMax: 200, defaultCores: 2, defaultMemoryMb: 2048, defaultDiskGb: null, fullClone: true, sleepRequiresTag: null, backupBeforeSleep: null, enrollUrl: null, ...over }) as never;
    const fields = ["name", "baseUrl", "tokenId", "defaultNode", "defaultStorage", "defaultPool", "sleepRequiresTag", "enrollUrl", "backupBeforeSleep"];
    await eachRefused(fields, (field, bad) => vm.create(host.organizationId, input({ [field]: field === "baseUrl" || field === "enrollUrl" ? `https://pve.example/${bad}` : bad })));
    expect(await vm.list(host.organizationId)).toEqual([]);
    const made = await vm.create(host.organizationId, input({ name: `ok-${randomUUID().slice(0, 8)}` }));
    await eachRefused(fields, (field, bad) => vm.update(host.organizationId, made.id, { [field]: bad } as never));
  });
});

describe("[TC-PDHOST-061] a key's label or scope and a token's name with a NUL or a lone surrogate are refused, not a 500, on PostgreSQL", () => {
  it("refuses them on a host's MCP key, a user's MCP token and an agent token", async () => {
    const { db, hosts, host } = await frames();
    const keys = new HostMcpKeysService(db.getRepository(HostMcpKey), hosts);
    await eachRefused(["label", "scopes"], (field, bad) =>
      keys.mint(host.organizationId, host.id, { label: field === "label" ? bad : "ok", expiresInDays: 30 as never, scopes: [field === "scopes" ? bad : "session.read"] as never }, null));
    expect(await keys.list(host.organizationId, host.id)).toEqual([]);
    const userKeys = new UserMcpKeysService(db.getRepository(UserMcpKey), { ceilingFor: async () => "admin" } as never);
    await eachRefused(["label"], (_field, bad) => userKeys.mint(host.organizationId, "u-mint", { label: bad, expiresInDays: 30 as never, tier: "read" }));
    expect(await userKeys.list(host.organizationId, "u-mint")).toEqual([]);
    const tokens = new AgentTokensService(db.getRepository(AgentToken), hosts, {} as never);
    await eachRefused(["name"], (_field, bad) => tokens.mint(host.organizationId, host.id, bad));
  });
});

describe("[TC-PDHOST-062] a Cloudflare connection: a typed domain is refused and what Cloudflare answers is stored cleaned, on PostgreSQL", () => {
  it("refuses a base domain with a NUL, and cleans an account id or policy name that has one", async () => {
    process.env.BETTER_AUTH_SECRET ||= "cloudflare-service-test-secret-at-least-32-chars";
    const { db, hosts, host } = await frames();
    const org = host.organizationId;
    const named = { account: "account-1", policy: "Team" };
    const answer = (result: unknown): Response => Response.json({ success: true, result });
    const send = async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.pathname === "/client/v4/zones") return answer([{ id: "zone-1", name: "example.com", account: { id: named.account, name: "Example" } }]);
      if (url.pathname.endsWith("/access/policies")) return answer([{ id: "policy-1", name: named.policy }]);
      return answer({});
    };
    const cloudflare = new CloudflareService(db.getRepository(IntegrationConnection), db.getRepository(HostConnector), db.getRepository(ServiceExposure), hosts, new HostServicesService(db.getRepository(HostService), hosts), new ExposureNames(db, {}), (token) => new CloudflareClient(token, send as typeof fetch));
    const put = (baseDomain: string) => cloudflare.put(org, { apiToken: "cloudflare-api-token-for-test", zoneId: "zone-1", baseDomain, accessPolicyId: "policy-1" });
    for (const bad of [BAD("apps"), SURROGATE("apps")]) {
      const refusal = await refused(put(`${bad}.example.com`));
      expect([refusal.code, refusal.statusCode]).toEqual(["TEXT_NOT_STORABLE", 400]);
    }
    expect(await cloudflare.get(org)).toBeNull();
    named.account = BAD("account");
    named.policy = SURROGATE("Team");
    const view = await put("apps.example.com");
    expect([view.accountId, view.accessPolicyName]).toEqual([CLEAN("account"), CLEAN("Team")]);
  });
});

describe("[TC-PDFLOW-460] an HTTP connection and a fleet setting with a NUL or a lone surrogate are refused or stored as typed, on PostgreSQL", () => {
  it("refuses the names and methods, keeps a URL percent-encoded and a header value and a path list whole", async () => {
    const { db, host } = await frames();
    const org = host.organizationId;
    const http = new HttpConnectionsService(db.getRepository(HttpConnection));
    const mk = (over: Record<string, unknown>) => ({ name: `c${randomUUID().slice(0, 8)}`, baseUrl: "https://svc.example/api", methods: ["GET"], headers: [], ...over }) as never;
    await eachRefused(["name", "methods", "headerName", "siteUrl"], (field, bad) => http.create(org, mk(
      field === "name" ? { name: bad } : field === "methods" ? { methods: [bad] } : field === "headerName" ? { headers: [{ name: bad, value: "v" }] } : { siteUrl: `https://s.example/${bad}` }), null));
    // A URL's NUL becomes %00 and a lone surrogate U+FFFD in the URL parser, before the value is stored: nothing reaches the column raw.
    for (const bad of [BAD("p"), SURROGATE("p")]) {
      const made = await http.create(org, mk({ baseUrl: `https://svc.example/${bad}` }), null);
      expect(made.baseUrl).not.toMatch(/\u0000|[\ud800-\udfff]/);
    }
    // A header value is encrypted JSON: a lone surrogate comes back as typed, and a NUL is already refused as a control character.
    expect((await refused(http.create(org, mk({ headers: [{ name: "X-Key", value: BAD("v") }] }), null))).code).toBe("CONNECTION_INVALID");
    const name = `c${randomUUID().slice(0, 8)}`;
    await http.create(org, mk({ name, headers: [{ name: "X-Key", value: SURROGATE("v") }] }), null);
    expect((await http.resolve(org, name))?.headers["X-Key"]).toBe(SURROGATE("v"));
    const fleet = new FleetSettingsService(db.getRepository(FleetSetting));
    fleet.setChangeListener(async () => undefined);
    const paths = [`/a${NUL_CHAR}b`, "/c\ud800d"];
    await fleet.update(org, { gitRoots: paths });
    expect((await fleet.resolve(org)).gitRoots).toEqual(paths);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The review's findings: what a person types is refused wherever it is typed, and the writers behind it are a net.
// ---------------------------------------------------------------------------------------------------------------------

describe("[TC-PDHOST-063] a workflow definition with a NUL or a lone surrogate in any string is refused with its path, on PostgreSQL", () => {
  it("refuses an approval option label on save and on update, and keeps the definition that was saved", async () => {
    const h = await harness(async () => answer("{}"));
    const approval = (label: string): Json => definition(
      [{ id: "ask", type: "approval", config: { title: "Deploy?", message: "Go on?", options: [{ id: "go", label }, { id: "stop", label: "Stop" }] } }],
      [["start", "ask"]],
    );
    for (const bad of [BAD("Go"), SURROGATE("Go")]) {
      const refusal = await refused(h.service.create(ORG, OWNER, approval(bad)));
      expect([refusal.code, refusal.statusCode]).toEqual(["TEXT_NOT_STORABLE", 400]);
      const fields = (refusal.details as { fields?: string[] } | undefined)?.fields ?? [];
      expect(fields).toHaveLength(1);
      expect(fields[0]).toMatch(/^definition\.nodes\[1\]\.config\.options\[0\]\.label$/);
      expect(refusal.message).not.toContain("Go");
    }
    const saved = await h.service.create(ORG, OWNER, approval("Go"));
    await refused(h.service.update(ORG, saved.id, OWNER, approval(BAD("Go"))));
    expect(JSON.stringify((await h.service.get(ORG, saved.id)).definition)).toContain('"label":"Go"');
  });
});

describe("[TC-PDFLOW-525] a notification action label with a NUL is stored cleaned and the notice is not lost, on PostgreSQL", () => {
  it("delivers a notice whose button label holds a NUL or a lone surrogate", async () => {
    const db = await migrated();
    const name = (db.options as { database?: string }).database;
    const sql = new SQL(`postgres://${process.env.POSTGRES_USER}:${process.env.POSTGRES_PASSWORD}@127.0.0.1:${process.env.POSTGRES_PORT}/${name}`);
    const notify = new NotifyService({ sql: sql as never, provider: "postgres", jobs: () => null, env: { NOTIFY_LINK_ORIGIN: "https://app.example" }, logger: { warn: () => {} }, audit: () => {}, channels: { webhook: { send: async () => {} } } as never, actionHandlers: new Map([["probe.go", async () => ({})]]) } as never);
    const target = await notify.createTarget({ name: `t-${randomUUID().slice(0, 8)}`, channel: "webhook", settings: { url: "https://hook.example/x" }, secrets: {}, enabled: true } as never, null);
    for (const word of [BAD, SURROGATE]) {
      let deliveryIds: string[] = [];
      const notices = new PdmuxNotices(async (request) => { deliveryIds = (await notify.notify({ ...request, targets: [target.name] })).deliveryIds; }, () => "https://app.example");
      await notices.emit({ event: "probe.label", title: "title", message: "message", localized: { en: { title: "title", message: "message" }, ko: { title: "title", message: "message" } }, actions: [{ handler: "probe.go", label: word("Go"), labels: { en: word("Go"), ko: word("Go") } }] } as unknown as PdmuxNotice);
      expect(deliveryIds).toHaveLength(1);
      const [action] = await sql`SELECT label FROM notify_actions ORDER BY "createdAt" DESC LIMIT 1`;
      expect(action?.label).toBe(CLEAN("Go"));
    }
    await sql.close();
  });
});

describe("[TC-PDHOST-064] text typed into a session's send box is refused, and what a workflow step sends is cleaned, on PostgreSQL", () => {
  it("answers 400 to a web or MCP caller and stores nothing", async () => {
    const { db, host } = await frames();
    const clock = { now: Date.now() };
    const service = new SessionDispatchService(
      { dispatches: db.getRepository(SessionDispatch), choices: db.getRepository(SessionAutomationChoice), automations: db.getRepository(SessionAutomation) },
      new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now),
      { async get() { return { id: host.id, organizationId: host.organizationId, enabled: true, agentVersion: "0.1.47" } as Host; } },
      { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: false }) },
      { isConnected: () => true, isReady: () => true, terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: true }), sendToHost: () => true },
      { async enqueue() {} },
      async () => true,
      () => clock.now,
    );
    const caller: DispatchCaller & SwitchCaller = { id: "u", name: "Owner", via: "web", by: "person" };
    const target = { backend: "native" as const, sessionKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
    await service.setEnabled(host.organizationId, host.id, target, true, caller);
    for (const via of ["web", "mcp"] as const) {
      for (const word of [BAD, SURROGATE]) {
        const refusal = await refused(service.submit({ organizationId: host.organizationId, hostId: host.id, target, action: "send", request: { text: word("typed"), submit: true }, caller: { ...caller, via } }));
        expect([refusal.code, refusal.statusCode]).toEqual(["TEXT_NOT_STORABLE", 400]);
      }
    }
    expect(await db.getRepository(SessionDispatch).countBy({ hostId: host.id, action: "send" })).toBe(0);
    const typed = await service.submit({ organizationId: host.organizationId, hostId: host.id, target, action: "send", request: { text: "caf\u00e9 \u{1F600}", submit: true }, caller });
    expect((await db.getRepository(SessionDispatch).findOneOrFail({ where: { id: typed.id } })).request?.text).toBe("caf\u00e9 \u{1F600}");
  });
});

describe("[TC-PDHOST-065] run inputs typed by a person are refused in the manual start, on PostgreSQL", () => {
  it("refuses a NUL or a lone surrogate in the manual start", async () => {
    const h = await harness(async () => answer("{}"));
    const flow = await h.service.create(ORG, OWNER, definition([], [], { inputs: [{ key: "q", label: "Q", type: "text", required: false }] }));
    for (const bad of [BAD("typed"), SURROGATE("typed")]) {
      const refusal = await refused(h.service.runManual(ORG, flow.id, OWNER, { q: bad }));
      expect([refusal.code, refusal.statusCode, (refusal.details as { fields?: string[] }).fields]).toEqual(["TEXT_NOT_STORABLE", 400, ["inputs.q"]]);
    }
    const run = await h.service.runManual(ORG, flow.id, OWNER, { q: "fine \u{1F600}" });
    expect((await h.run(run.id)).inputs).toEqual({ q: "fine \u{1F600}" });
  });
});

describe("[TC-PDHOST-066] a layout's name with a NUL or a lone surrogate is refused, not stored changed, on PostgreSQL", () => {
  it("refuses it on create and on rename", async () => {
    const { db, hosts } = await frames();
    const prefs = new PrefsService(db.getRepository(UserLayout), db.getRepository(UserHostPref), hosts);
    const user = `u-${randomUUID().slice(0, 8)}`;
    for (const bad of [BAD("Mine"), SURROGATE("Mine")]) {
      expect((await refused(prefs.createLayout(user, bad, { cells: [] }))).code).toBe("TEXT_NOT_STORABLE");
    }
    const made = await prefs.createLayout(user, "Mine \u{1F600}", { cells: [] });
    for (const bad of [BAD("Yours"), SURROGATE("Yours")]) {
      expect((await refused(prefs.renameLayout(user, made.name, bad))).code).toBe("TEXT_NOT_STORABLE");
    }
    expect(await db.getRepository(UserLayout).countBy({ userId: user })).toBe(1);
  });
});

describe("[TC-PDFLOW-526] a run's subject written by the engine is stored cleaned, on PostgreSQL", () => {
  it("cleans a subject key and URL set by a query builder", async () => {
    const h = await harness(async () => answer("{}"));
    const flow = await h.service.create(ORG, OWNER, definition([], []));
    const run = await h.service.runManual(ORG, flow.id, OWNER, {});
    await h.db.getRepository(WorkflowRun).createQueryBuilder().update().set({ subjectKey: BAD("ISS-1"), subjectUrl: `https://t.example/${SURROGATE("i")}` }).where("id = :id", { id: run.id }).execute();
    const stored = await h.run(run.id);
    expect([stored.subjectKey, stored.subjectUrl]).toEqual([CLEAN("ISS-1"), `https://t.example/${CLEAN("i")}`]);
  });
});

describe("[TC-PDHOST-067] the text check never refuses what core's own validation accepts, on PostgreSQL", () => {
  it("saves the deepest request body core allows and updates a workflow saved that way", async () => {
    const h = await harness(async () => answer("{}"));
    let body: unknown = "leaf";
    for (let level = 0; level < WORKFLOW_JSON_DEPTH; level += 1) body = level % 2 === 0 ? { n: body } : [body];
    const deepest = (): Json => definition([{ id: "call", type: "http.request", config: { connection: "service", method: "POST", path: "/x", body } }], [["start", "call"]]);
    const saved = await h.service.create(ORG, OWNER, deepest());
    await h.service.update(ORG, saved.id, OWNER, { ...deepest(), name: "Renamed deep flow" });
    expect((await h.service.get(ORG, saved.id)).name).toBe("Renamed deep flow");
  });
});

describe("[TC-PDHOST-068] a layout saved with a typed `label` in its payload is refused like a layout name, on PostgreSQL", () => {
  it("refuses a NUL or a lone surrogate there and stores nothing", async () => {
    const { db, hosts } = await frames();
    const prefs = new PrefsService(db.getRepository(UserLayout), db.getRepository(UserHostPref), hosts);
    const user = `u-${randomUUID().slice(0, 8)}`;
    for (const bad of [BAD("Mine"), SURROGATE("Mine")]) {
      expect((await refused(prefs.putLayout(user, "default", { cells: [], label: bad }, undefined))).code).toBe("TEXT_NOT_STORABLE");
    }
    expect(await db.getRepository(UserLayout).countBy({ userId: user })).toBe(0);
    await prefs.putLayout(user, "default", { cells: [], label: "Fine \u{1F600}" }, undefined);
    expect((await db.getRepository(UserLayout).findOneOrFail({ where: { userId: user } })).payload.label).toBe("Fine \u{1F600}");
  });
});

describe("[TC-PDFLOW-544] a run start answers 404 for an unknown workflow before it looks at what was typed", () => {
  it("answers 404 for an unknown workflow whatever the input holds, and refuses a value past the bound for one that exists", async () => {
    const h = await harness(async () => answer("{}"));
    const huge = { q: Array.from({ length: 20_001 }, () => 1) };
    expect((await refused(h.service.runManual(ORG, randomUUID(), OWNER, huge))).code).toBe("WORKFLOW_NOT_FOUND");
    const flow = await h.service.create(ORG, OWNER, definition([], []));
    expect((await refused(h.service.runManual(ORG, flow.id, OWNER, huge))).code).toBe("TEXT_TOO_COMPLEX");
  });
});

describe("[TC-PDFLOW-545] a step typed into a run is refused by the rule of a saved definition, on PostgreSQL", () => {
  /** A run that waits for a person, and what each title no database stores was answered in its later step. */
  async function typedInto() {
    const h = await harness(async () => answer("{}"));
    const flow = await h.service.create(ORG, OWNER, definition(
      [{ id: "ask", type: "approval", config: { title: "Go?", message: "Go on?", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] } }, { id: "wait", type: "delay", config: { ms: 5000 } }],
      [["start", "ask"], ["ask", "wait", "go"]],
    ));
    const run = await h.service.runManual(ORG, flow.id, OWNER, {});
    const before = await h.run(run.id);
    const refusals: AppException[] = [];
    for (const bad of [BAD("Later"), SURROGATE("Later")]) {
      refusals.push(await refused(h.service.editRun(ORG, run.id, OWNER, { revision: before.revision, action: "update", nodeId: "wait", node: { name: bad, config: { ms: 6000 } } })));
    }
    return { refusals, after: await h.run(run.id) };
  }

  it("refuses a NUL or a lone surrogate in a later step's title, and changes nothing", async () => {
    const { refusals, after } = await typedInto();
    expect(refusals.map((refusal) => [refusal.code, refusal.statusCode])).toEqual([["TEXT_NOT_STORABLE", 400], ["TEXT_NOT_STORABLE", 400]]);
    expect(JSON.stringify(after.definition ?? "")).not.toContain("Later");
  });

  it("[TC-PDFLOW-568] names the step as the other writers do: a path under `nodes`, which the screen resolves to the step's title", async () => {
    const { refusals } = await typedInto();
    expect(refusals.map((refusal) => (refusal.details as { fields?: string[] }).fields)).toEqual([["definition.nodes[0].name"], ["definition.nodes[0].name"]]);
  });
});

/**
 * Claims and notes on PostgreSQL: an organization and a host of their own per test (the tests share one database),
 * the host reporting `sessions`, and the services as the server builds them. `notes()` is one more server process.
 */
async function coordination(sessions: string[], db?: DataSource) {
  const source = db ?? (await migrated());
  const org = `org-${randomUUID().slice(0, 8)}`;
  const hostId = randomUUID();
  const hosts = source.getRepository(Host);
  await hosts.insert({ id: hostId, organizationId: org, label: "build-01", lastHeartbeat: { sessions: sessions.map((tmuxId): MuxSession => ({ name: `w${tmuxId.slice(1)}`, tmuxId, attached: 0, windows: 1 })) } as never });
  const clock = { now: Date.now() };
  const lookup = {
    async get(organizationId: string, id: string) {
      const host = await hosts.findOne({ where: { id, organizationId } });
      if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      return host;
    },
    reported: (organizationId: string, label?: string) => hosts.findBy({ organizationId, ...(label !== undefined ? { label } : {}) }),
  };
  const claims = new ClaimsService(
    source.getRepository(WorkClaim),
    { ...lookup, labels: async (ids) => new Map((await hosts.findBy({ id: In([...ids]) })).map((row) => [row.id, row.label])) },
    { publishClaimsChanged: () => undefined },
    null,
    () => clock.now,
  );
  const retention = { days: FLEET_SETTING_DEFAULTS.sessionNoteRetentionDays };
  const notes = (): SessionNotesService => new SessionNotesService(source.getRepository(SessionNote), source.getRepository(SessionNoteMute), lookup, { publishNotesChanged: () => undefined }, async () => retention.days, () => clock.now);
  const slots = new AutomationSlots(source, source.getRepository(AutomationSlot), () => clock.now);
  const ref = (tmuxId: string): NoteSessionRef => ({ hostId, backend: "tmux", sessionKey: tmuxId });
  const lease = async (tmuxId: string): Promise<{ holderId: string; slotId: string }> => {
    const holderId = randomUUID();
    if (!(await slots.claim([{ resource: `lease:${hostId}/tmux/${tmuxId}`, organizationId: org, hostId, kind: "lease", holderId, expiresAt: new Date(clock.now + 3_600_000) }]))) throw new Error("The lease was not taken");
    const slot = await slots.byHolder(holderId, "lease");
    if (!slot) throw new Error("The lease has no row");
    return { holderId, slotId: slot.id };
  };
  const claimRows = () => source.getRepository(WorkClaim).find({ where: { organizationId: org } });
  return { db: source, org, hostId, clock, retention, claims, notes, slots, ref, lease, claimRows };
}

const refusalOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return error.code;
    throw error;
  }
  throw new Error("expected a refusal");
};

describe("[TC-PDCOORD-090] a claim a run sets under its lease goes with the lease, on PostgreSQL", () => {
  it("[TC-PDCOORD-090] is deleted with the lease row by the foreign key, and a set under a lease that is gone is refused as CLAIM_NO_LEASE", async () => {
    const c = await coordination(["$3"]);
    const { holderId, slotId } = await c.lease("$3");
    const set = await c.claims.setForRun(c.org, c.ref("$3"), { repo: "acme/app", paths: ["src/**"], stage: "implement" }, slotId);
    expect(set.created).toBe(true);
    expect((await c.claimRows()).map((row) => row.leaseSlotId)).toEqual([slotId]);
    // A claim a person set on the same session stays: it holds no lease.
    await c.claims.set(c.org, c.ref("$3"), { repo: "acme/docs", stage: "plan" });
    await c.slots.release(holderId);
    expect((await c.claimRows()).map((row) => row.repo)).toEqual(["acme/docs"]);
    // The lease row is gone: the foreign key refuses the insert (23503), which the service reads as the run's lease ending.
    expect(await refusalOf(c.claims.setForRun(c.org, c.ref("$3"), { repo: "acme/app", paths: ["src/**"], stage: "implement" }, slotId))).toBe("CLAIM_NO_LEASE");
    expect((await c.claimRows()).map((row) => row.repo)).toEqual(["acme/docs"]);
  });
});

describe("[TC-PDCOORD-091] two sets racing for one repository, on PostgreSQL", () => {
  it("[TC-PDCOORD-091] for one session: both answer, one creates and the other updates it, and one row is kept", async () => {
    const c = await coordination(["$3"]);
    for (let round = 0; round < 10; round++) {
      const repo = `acme/race-${round}`;
      const answers = await Promise.all([
        c.claims.set(c.org, c.ref("$3"), { repo, paths: ["src/**"], stage: "implement" }),
        c.claims.set(c.org, c.ref("$3"), { repo, paths: ["lib/**"], stage: "implement" }),
      ]);
      expect(answers.filter((answer) => answer.created)).toHaveLength(1);
      expect((await c.claimRows()).filter((row) => row.repo === repo)).toHaveLength(1);
    }
  });

  it("[TC-PDCOORD-091] from two runs' sessions: at least one of the two answers names the other, and each session's claim then shows the overlap", async () => {
    const c = await coordination(["$3", "$4"]);
    const three = await c.lease("$3");
    const four = await c.lease("$4");
    for (let round = 0; round < 10; round++) {
      const repo = `acme/both-${round}`;
      const [first, second] = await Promise.all([
        c.claims.setForRun(c.org, c.ref("$3"), { repo, paths: ["src/**"], stage: "implement" }, three.slotId),
        c.claims.setForRun(c.org, c.ref("$4"), { repo, paths: ["src/a.ts"], stage: "implement" }, four.slotId),
      ]);
      expect(first.overlaps.length + second.overlaps.length).toBeGreaterThanOrEqual(1);
    }
    const current = await c.claims.current(c.org, c.ref("$3"));
    expect(current).toHaveLength(10);
    expect(current.every((entry) => entry.overlaps.length === 1)).toBe(true);
  });
});

describe("[TC-PDCOORD-108] a note's text and sender name with a NUL or a lone surrogate are cleaned before they are stored, on PostgreSQL", () => {
  it("[TC-PDCOORD-108] stores the cleaned words, and answers 400 NOTE_EMPTY with no row for a note that cleaning leaves empty", async () => {
    const c = await coordination(["$3"]);
    const notes = c.notes();
    const rows = () => c.db.getRepository(SessionNote).find({ where: { organizationId: c.org } });
    // A note is read as words by a program and a person, so the notes rule cleans it (`cleanNoteText`): a NUL is dropped and
    // half of a character becomes U+FFFD. PostgreSQL refuses either in a text column, so without the cleaning this send fails.
    for (const [word, text, name] of [[BAD, "note", "Ann"], [SURROGATE, CLEAN("note"), CLEAN("Ann")]] as const) {
      const sent = await notes.send(c.org, c.ref("$3"), { kind: "person", key: `person:${randomUUID()}`, name: word("Ann") }, word("note"));
      const row = await c.db.getRepository(SessionNote).findOneByOrFail({ id: sent.id });
      expect([row.text, row.senderName]).toEqual([text, name]);
      expect(clean([row.text, row.senderName])).toBe(true);
    }
    expect(await rows()).toHaveLength(2);
    const empty = await refused(notes.send(c.org, c.ref("$3"), { kind: "person", key: `person:${randomUUID()}`, name: "Ann" }, NUL_CHAR));
    expect([empty.code, empty.statusCode]).toEqual(["NOTE_EMPTY", 400]);
    expect(await rows()).toHaveLength(2);
  });
});

describe("[TC-PDCOORD-092] the note limit holds across server processes, on PostgreSQL", () => {
  const from = (c: { hostId: string }): NoteSender => ({ kind: "session", key: `session:${c.hostId}/tmux/$4`, name: "w4 (build-01)" });

  it("[TC-PDCOORD-092] a send waits while another process holds the session's lock, and goes on once it is let go", async () => {
    // Deterministic, where the race below is not: without the lock the send would be written at once.
    const c = await coordination(["$3", "$4"]);
    const notes = () => c.db.getRepository(SessionNote).countBy({ hostId: c.hostId, sessionKey: "$3" });
    const other = c.db.createQueryRunner();
    await other.connect();
    await other.startTransaction();
    try {
      await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [noteLockKey(c.org, c.ref("$3"))]);
      let sent = false;
      const sending = c.notes().send(c.org, c.ref("$3"), from(c), "after the other process").then(() => {
        sent = true;
      });
      await Bun.sleep(750);
      expect(sent).toBe(false);
      expect(await notes()).toBe(0);
      await other.commitTransaction();
      await sending;
      expect(sent).toBe(true);
      expect(await notes()).toBe(1);
    } finally {
      if (other.isTransactionActive) await other.rollbackTransaction();
      await other.release();
    }
  });

  it("[TC-PDCOORD-092] thirty parallel sends from one sender through two servers take exactly ten, and refuse the rest by the limit", async () => {
    const c = await coordination(["$3", "$4"]);
    const servers = [c.notes(), c.notes()];
    const outcomes = await Promise.allSettled(Array.from({ length: 30 }, (_, index) => servers[index % 2]!.send(c.org, c.ref("$3"), from(c), `p${index} \u{1f600}`)));
    const refused = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason instanceof AppException ? outcome.reason.code : String(outcome.reason)] : []));
    // What was taken, not what was kept: a sender's room trims what it keeps to ten whatever the limit did.
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(10);
    expect(refused).toEqual(Array.from({ length: 20 }, () => "NOTE_RATE_LIMITED"));
    // The lock key is safe for any text: Postgres refuses a text parameter with a NUL, and takes the key made of it.
    const odd: NoteSessionRef = { hostId: c.hostId, backend: "tmux", sessionKey: "$\u0000x\ud800" };
    const lock = (key: string) => c.db.transaction((transaction) => transaction.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]));
    await expect(lock(`notes|${c.org}|${odd.hostId}|${odd.backend}|${odd.sessionKey}`)).rejects.toThrow();
    await lock(noteLockKey(c.org, odd));
  });
});

describe("[TC-PDCOORD-100] one overlap note about each other session, on PostgreSQL", () => {
  it("[TC-PDCOORD-100] ten overlaps about one session sent through two servers at once leave one note about it, beside a person's", async () => {
    const c = await coordination(["$3", "$4"]);
    const servers = [c.notes(), c.notes()];
    await servers[0]!.send(c.org, c.ref("$3"), { kind: "person", key: "person:u1", name: "Pat" }, "read me first");
    const about = `session:${c.hostId}/tmux/$4`;
    await Promise.all(Array.from({ length: 10 }, (_, index) => servers[index % 2]!.leaveOverlap(c.org, c.ref("$3"), `overlap ${index}`, `claim.overlap:c4@${index + 1}:c3@1`, about)));
    // The clock stands still here, so the two rows share a time: compare them by kind, not by order.
    const rows = await c.db.getRepository(SessionNote).find({ where: { hostId: c.hostId, sessionKey: "$3" }, order: { senderKind: "ASC" } });
    expect(rows.map((row) => row.senderKind)).toEqual(["pdmux", "person"]);
    expect(rows[1]?.text).toBe("read me first");
    expect(rows[0]?.dedupeKey).toMatch(/^about:[0-9a-f]{32}\|claim\.overlap:c4@\d+:c3@1$/);
  });
});

describe("[TC-PDCOORD-097] a claim's audit entry leaves the other entries of its batch, on PostgreSQL", () => {
  it("[TC-PDCOORD-097] writes a claim entry whose claim held half of a character, and its neighbour, in one batch", async () => {
    const db = await migrated();
    const { host, port, username, password, database: name } = db.options as { host: string; port: number; username: string; password: string; database: string };
    const sql = new Bun.SQL(`postgres://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}/${name}`);
    try {
      const audit = new AuditService(sql, { dialect: "postgres", enabled: async () => true, queue: { flushIntervalMs: 60_000 } });
      const marker = randomUUID();
      // What an older server stored, or a frame carried: half of an emoji in the issue, the session and the host's label.
      const claim = { id: marker, repo: "acme/app", issue: "PD-7 \ud83d", stage: "plan", paths: ["src/**"], owner: { name: "w3" } } as unknown as ClaimView;
      audit.recordLater({ action: "claim.set", targetType: "claim", targetId: marker, metadata: claimAuditMetadata(claim, { session: "$3\ude00" }) });
      audit.recordLater(localClaimAudit("claim.release", { hostId: randomUUID(), hostLabel: "build \ud83d", organizationId: "o", backend: "tmux", sessionKey: "$3" }, claim));
      audit.recordLater({ action: "host.update", targetType: "host", targetId: marker, metadata: { label: "build-01" } });
      await audit.flush();
      const rows = await sql<{ action: string; actorName: string | null; metadata: Record<string, unknown> }[]>`
        SELECT "action", "actorName", "metadata" FROM "audit_logs" WHERE "targetId" = ${marker} ORDER BY "action"`;
      expect(rows.map((row) => row.action)).toEqual(["claim.release", "claim.set", "host.update"]);
      expect(rows[1]?.metadata).toMatchObject({ issue: "PD-7 \ufffd", session: "$3\ufffd" });
      expect(rows[0]?.actorName).toBe("w3 (build \ufffd)");
    } finally {
      await sql.close();
    }
  });
});

describe("[TC-PDCOORD-093] the claim-lease and session-note migrations go down and up again, on PostgreSQL", () => {
  it("[TC-PDCOORD-093] with rows in place: down removes what each added and keeps the rest, up puts it back as the entities declare", async () => {
    const db = await newMigrated("pdmux_coord_migrations");
    const runner = db.createQueryRunner();
    const exists = async (table: string): Promise<boolean> => (await runner.query(`SELECT to_regclass($1) IS NOT NULL AS "found"`, [`public.${table}`]))[0].found === true;
    const column = async (): Promise<boolean> => (await runner.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'work_claims' AND column_name = 'leaseSlotId'`)).length === 1;
    const indexes = async (table: string): Promise<string[]> => (await runner.query(`SELECT indexname FROM pg_indexes WHERE tablename = $1 ORDER BY indexname`, [table])).map((row: { indexname: string }) => row.indexname);
    try {
      const c = await coordination(["$3"], db);
      const { slotId } = await c.lease("$3");
      await c.claims.setForRun(c.org, c.ref("$3"), { repo: "acme/app", stage: "implement" }, slotId);
      await c.notes().send(c.org, c.ref("$3"), { kind: "person", key: "person:u1", name: "Pat" }, "before the round trip");

      await new KeepNoteSessionTimes1797402100000().down(runner);
      await new KeepSessionCreationTime1797401100000().down(runner);
      await new AutomatedInputByDefault1797401000000().down(runner);
      await new WakeOnSessionNotes1797400900000().down(runner);
      await new AddSessionNotes1792860000000().down(runner);
      expect([await exists("session_notes"), await exists("session_note_mutes")]).toEqual([false, false]);
      await new AddClaimLeases1792850000000().down(runner);
      expect(await column()).toBe(false);
      // Read without the entity, which names the column that is gone.
      expect(await runner.query(`SELECT "repo" FROM "work_claims" WHERE "organizationId" = $1`, [c.org])).toEqual([{ repo: "acme/app" }]);

      await new AddClaimLeases1792850000000().up(runner);
      expect(await column()).toBe(true);
      const cascade = await runner.query(`SELECT confdeltype FROM pg_constraint WHERE conname = 'FK_work_claims_lease_slot'`);
      expect(cascade).toEqual([{ confdeltype: "c" }]);
      expect(await indexes("work_claims")).toContain("IDX_work_claims_lease_slot");
      await new AddSessionNotes1792860000000().up(runner);
      await new KeepSessionNotes1797400600000().up(runner);
      await new WakeOnSessionNotes1797400900000().up(runner);
      await new AutomatedInputByDefault1797401000000().up(runner);
      await new KeepSessionCreationTime1797401100000().up(runner);
      await new KeepNoteSessionTimes1797402100000().up(runner);
      expect(await indexes("session_notes")).toEqual(expect.arrayContaining(["IDX_session_notes_dedupe", "IDX_session_notes_expires", "IDX_session_notes_sender", "IDX_session_notes_target"]));
      // What the entities declare works on the tables the migration made again.
      const sent = await c.notes().send(c.org, c.ref("$3"), { kind: "person", key: "person:u1", name: "Pat" }, "after the round trip \u{1f600}");
      expect((await c.notes().list(c.org, c.ref("$3"))).notes.map((note) => note.id)).toEqual([sent.id]);
      await c.notes().setAccepting(c.org, c.ref("$3"), false);
      expect((await c.notes().read(c.org, c.ref("$3"))).accepting).toBe(false);
    } finally {
      await runner.release();
      await db.destroy();
    }
  });
});

describe("[TC-PDCOORD-139] the migration that keeps notes goes down and up again, on PostgreSQL", () => {
  it("[TC-PDCOORD-139] with notes in place: each keeps its life, its text and its reading, and sessions receive what they did", async () => {
    const db = await newMigrated("pdmux_note_migration");
    const runner = db.createQueryRunner();
    const migration = new KeepSessionNotes1797400600000();
    const before = `"id", "organizationId", "hostId", "backend", "sessionKey", "senderKind", "senderKey", "senderName", "kind", "text", "dedupeKey", "createdAt", "readAt", "expiresAt"`;
    const rows = (): Promise<Record<string, unknown>[]> => runner.query(`SELECT ${before} FROM "session_notes" ORDER BY "createdAt", "id"`);
    const shape = async (): Promise<unknown> => [
      await runner.query(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = 'session_notes' ORDER BY column_name`),
      await runner.query(`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'session_notes' ORDER BY indexname`),
      await runner.query(`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'session_notes'::regclass ORDER BY conname`),
    ];
    try {
      const c = await coordination(["$3", "$4"], db);
      const upgraded = await shape();
      await migration.down(runner);
      const earlier = await shape();
      expect(earlier).not.toEqual(upgraded);
      // What a server of the release before wrote: unread, read, pushed out, an overlap note, one that ran out, and a sender that was no session.
      const at = (seconds: number): Date => new Date(c.clock.now + seconds * 1000);
      const insert = (values: { to: string; key: string | null; kind?: string; name: string; text: string; dedupe?: string; age: number; read?: Date; expires: Date; what?: string }): Promise<unknown> =>
        runner.query(
          `INSERT INTO "session_notes" ("organizationId", "hostId", "backend", "sessionKey", "senderKind", "senderKey", "senderName", "kind", "text", "dedupeKey", "createdAt", "readAt", "expiresAt")
           VALUES ($1, $2, 'tmux', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [c.org, c.hostId, values.to, values.kind ?? "session", values.key, values.name, values.what ?? "text", values.text, values.dedupe ?? null, at(-values.age), values.read ?? null, values.expires],
        );
      const w4 = `session:${c.hostId}/tmux/$4`;
      await insert({ to: "$3", key: w4, name: "w4 (build-01)", text: "unread \u{1f600}", age: 50, expires: at(3600) });
      await insert({ to: "$3", key: w4, name: "w4 (build-01)", text: "read", age: 40, read: at(-30), expires: at(3600) });
      await insert({ to: "$3", key: w4, name: "w4 (build-01)", text: "", age: 45, expires: at(-20) });
      await insert({ to: "$3", key: "person:u1", kind: "person", name: "Pat", text: "from Pat", age: 35, expires: at(3600) });
      await insert({ to: "$3", key: null, kind: "pdmux", name: "pdmux", text: "w4 overlaps you", dedupe: `overlap:${w4}`, age: 30, expires: at(3600), what: "overlap" });
      await insert({ to: "$4", key: "session:not a host/tmux/$1", name: "odd", text: "a key no server wrote", age: 25, expires: at(3600) });
      const old = await rows();
      expect(old).toHaveLength(6);

      await migration.up(runner);
      expect(await rows()).toEqual(old);
      expect(await shape()).toEqual(upgraded);
      expect(await runner.query(`SELECT DISTINCT "sessionName", "sessionEndedAt", "senderSessionName", "senderEndedAt", "senderUnreported", "readBy", "textKo" FROM "session_notes"`)).toEqual([
        { sessionName: null, sessionEndedAt: null, senderSessionName: null, senderEndedAt: null, senderUnreported: null, readBy: null, textKo: null },
      ]);
      const listed = await c.notes().list(c.org, c.ref("$3"));
      expect([listed.unread, listed.notes.map((note) => [note.text, note.read])]).toEqual([3, [["unread \u{1f600}", false], ["read", true], ["from Pat", false], ["w4 overlaps you", false]]]);
      // People read them too, the note that was read before with nobody named.
      const page = await c.notes().exchange(c.org, c.ref("$3"));
      expect(page.notes.map((note) => [note.text, note.from.kind === "session" && note.from.hidden ? "?" : note.from.name, note.readAt !== null, note.readBy])).toEqual([
        ["w4 overlaps you", "pdmux", false, null], ["from Pat", "Pat", false, null], ["read", "w4", true, null], ["unread \u{1f600}", "w4", false, null],
      ]);
      // An overlap notice from before has one sentence, and a Korean screen shows it.
      expect((await c.notes().exchange(c.org, c.ref("$3"), { locale: "ko" })).notes.map((note) => note.text)).toEqual(page.notes.map((note) => note.text));
      expect(await c.notes().sweep()).toBe(0);
      await c.notes().noteHeartbeat(c.hostId, [{ name: "w3", tmuxId: "$3", attached: 0, windows: 1 }, { name: "w4", tmuxId: "$4", attached: 0, windows: 1 }]);
      expect(await rows()).toEqual(old);

      // Down with notes the release after wrote: they stay as the release before reads them.
      await c.notes().ack(c.org, c.ref("$3"), [page.notes[1]?.id ?? ""], "session");
      const after = await rows();
      await migration.down(runner);
      expect(await shape()).toEqual(earlier);
      expect(await rows()).toEqual(after);
      await migration.up(runner);
      expect(await shape()).toEqual(upgraded);
      await expect(runner.query(`UPDATE "session_notes" SET "readBy" = 'somebody'`)).rejects.toThrow("CHK_session_notes_read_by");
    } finally {
      await runner.release();
      await db.destroy();
    }
  });
});

describe("[TC-PDCOORD-126] the exchanged notes people read, on PostgreSQL", () => {
  it("[TC-PDCOORD-126] groups by the two ends, searches text and names literally, and pages through notes of one time", async () => {
    const c = await coordination(["$3", "$4", "$5"]);
    const say = async (from: string, to: string, text: string): Promise<string> => {
      c.clock.now += 1000;
      return (await c.notes().send(c.org, c.ref(to), await c.notes().sessionSender(c.org, c.ref(from)), text)).id;
    };
    await say("$3", "$4", "Rebase \u{1f600} src/API first");
    await say("$4", "$3", "\ub2e4\uc74c\uc5d0 100% a_b, not a\\b");
    await say("$5", "$3", "'; DROP TABLE session_notes; --");
    const found = async (q: string): Promise<string[]> => (await c.notes().exchanges(c.org, { q })).exchanges.map((entry) => `${entry.last.text.slice(0, 4)} ${entry.notes}/${entry.unread}`);
    expect(await found("")).toEqual(["'; D 1/1", "\ub2e4\uc74c\uc5d0  2/2"]);
    for (const q of ["rebase \u{1f600} SRC", "\uc74c\uc5d0 100%", "a_b", "a\\b", "%", "W4"]) expect([q, await found(q)]).toEqual([q, ["\ub2e4\uc74c\uc5d0  2/2"]]);
    expect(await found("drop table")).toEqual(["'; D 1/1"]);
    for (const q of ["1_0", "a%b", "\\\\", "' OR '1'='1", "build-01"]) expect([q, await found(q)]).toEqual([q, []]);

    const sender = await c.notes().sessionSender(c.org, c.ref("$5"));
    await c.db.getRepository(SessionNote).insert(Array.from({ length: 103 }, (_, index) => ({
      organizationId: c.org, ...c.ref("$4"), senderKind: "session" as const, senderKey: sender.key, senderName: sender.name, senderSessionName: "w5",
      kind: "text" as const, text: `n${index}`, createdAt: new Date(c.clock.now - 3_600_000 - Math.floor(index / 3) * 1000), readAt: null, expiresAt: new Date(c.clock.now + 60_000),
    })));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await c.notes().exchange(c.org, c.ref("$5"), cursor === undefined ? {} : { cursor });
      seen.push(...page.notes.map((note) => note.text));
      cursor = page.next ?? undefined;
    } while (cursor !== undefined);
    expect([seen.length, new Set(seen).size]).toEqual([104, 104]);
  });

  it("[TC-PDCOORD-142] an overlap notice is read and found in Korean on a Korean screen, refreshed in place, and the session's copy is the English one", async () => {
    const c = await coordination(["$3", "$4"]);
    const [w3, w4] = [c.ref("$3"), c.ref("$4")];
    const texts = async (locale?: "en" | "ko"): Promise<string[]> => (await c.notes().exchange(c.org, w3, { ...(locale ? { locale } : {}) })).notes.map((note) => note.text);
    const found = async (q: string, locale: "en" | "ko"): Promise<string[]> => (await c.notes().exchanges(c.org, { q, locale })).exchanges.map((entry) => entry.last.text);
    for (const round of ["first", "second"]) {
      await c.notes().leaveOverlap(c.org, w3, `w4 overlaps you \u{1f600} ${round}`, "overlap:same", `session:${w4.hostId}/tmux/$4`, `w4 \uc138\uc158\uacfc 100% \uacb9\uce69\ub2c8\ub2e4 \u{1f600} ${round}`);
    }
    const [english, korean] = ["w4 overlaps you \u{1f600} second", "w4 \uc138\uc158\uacfc 100% \uacb9\uce69\ub2c8\ub2e4 \u{1f600} second"];
    expect([await texts("ko"), await texts("en"), await texts()]).toEqual([[korean], [english], [english]]);
    expect((await c.notes().list(c.org, w3)).notes.map((note) => note.text)).toEqual([english]);
    expect([await found("100% \uacb9\uce69", "ko"), await found("100% \uacb9\uce69", "en"), await found("overlaps YOU \u{1f600}", "ko"), await found("\uc138\uc158%\uacb9", "ko")]).toEqual([[korean], [], [korean], []]);
  });

  it("[TC-PDCOORD-136] an ended session's notes stay for people and reach no later session, and go with the retention", async () => {
    const c = await coordination(["$3", "$4"]);
    await c.notes().send(c.org, c.ref("$3"), await c.notes().sessionSender(c.org, c.ref("$4")), "kept");
    const report = (names: [string, string][]): MuxSession[] => names.map(([tmuxId, name]) => ({ name, tmuxId, attached: 0, windows: 1 }));
    const beat = async (names: [string, string][]): Promise<void> => {
      c.clock.now += 1000;
      await c.db.getRepository(Host).update({ id: c.hostId }, { lastHeartbeat: { sessions: report(names) } as never });
      await c.notes().noteHeartbeat(c.hostId, report(names));
    };
    await beat([["$9", "w9"]]);
    const endedAt = new Date(c.clock.now);
    await beat([["$3", "the next"], ["$4", "w4"]]);
    expect(await c.notes().list(c.org, c.ref("$3"))).toEqual({ notes: [], unread: 0, more: 0 });
    expect((await c.notes().exchange(c.org, c.ref("$3"))).notes).toEqual([]);
    expect((await c.notes().exchange(c.org, c.ref("$3"), { endedAt })).notes).toMatchObject([
      { text: "kept", direction: "received", deliverable: false, from: { name: "w4", endedAt: endedAt.toISOString() }, to: { name: "w3", endedAt: endedAt.toISOString() } },
    ]);
    const rows = (): Promise<number> => c.db.getRepository(SessionNote).countBy({ organizationId: c.org });
    c.clock.now += 29 * 24 * 60 * 60 * 1000;
    await c.notes().sweep();
    expect(await rows()).toBe(1);
    c.retention.days = 7;
    await c.notes().sweep();
    expect(await rows()).toBe(0);
  });
});

describe("[TC-PDFLOW-480] a run's tags on a lease row, on PostgreSQL", () => {
  it("stores tags cut at an emoji and cleaned of direction characters in jsonb, and refuses a lease that is not the run's or has run out", async () => {
    const h = await harness(async () => answer("", "text/plain"));
    const slots = new AutomationSlots(h.db, h.db.getRepository(AutomationSlot), () => h.clock.now);
    const run = randomUUID();
    const leaseId = randomUUID();
    const resource = `lease:${randomUUID()}/tmux/$1`;
    await slots.claim([{ resource, organizationId: ORG, hostId: randomUUID(), kind: "lease", holderId: leaseId, ownerId: "owner", runId: run, expiresAt: new Date(h.clock.now + 60_000) }]);
    // A NUL and half of a character too: jsonb refuses both, so cleanRunTags is what lets the row be written.
    const tags = cleanRunTags([`${"a".repeat(31)}\u{1F600}\u{1F600}`, "\u202egnp.exe\u202c fix", "x\u0000y\ud800z"]);
    expect(await slots.setRunTags(leaseId, run, tags)).toBe(true);
    const row = await h.db.getRepository(AutomationSlot).findOneByOrFail({ holderId: leaseId });
    expect(row.runTags).toEqual([`${"a".repeat(31)}\u{1F600}`, "gnp.exe fix", "xy\ufffdz"]);
    expect(JSON.stringify(row.runTags)).not.toMatch(LONE_SURROGATE);
    // Another run's id, and a lease taken with no run, take nothing.
    expect(await slots.setRunTags(leaseId, randomUUID(), ["x"])).toBe(false);
    // A lease that ran out between the read and the write.
    h.clock.now += 61_000;
    expect(await slots.setRunTags(leaseId, run, ["late"])).toBe(false);
    expect((await h.db.getRepository(AutomationSlot).findOneByOrFail({ holderId: leaseId })).runTags).toEqual(row.runTags);
  });
});

describe("that a run began, on PostgreSQL", () => {
  it("[TC-PDAUTO-564] is told once by two sweeps, and the migration for it leaves the runs there are as they were", async () => {
    const h = await harness(async () => answer("{}"));
    const told: string[] = [];
    h.engine.setPorts({ events: { run: (_run, what) => void told.push(what), stepFailed: () => undefined, approval: () => undefined, reminded: () => undefined, decided: () => undefined } });
    // The host is not there, so the run is over at once: its start is told late all the same.
    const workflow = await h.service.create(ORG, OWNER, definition([{ id: "act", type: "host.exec", config: { hostId: randomUUID(), command: "true" } }], [["start", "act"]]));
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.drain();
    expect(told).toEqual(["running", "failed"]);
    expect((await h.run(run.id)).startToldAt).toBeInstanceOf(Date);
    const sweeps = async (): Promise<void> => {
      await Promise.all([h.engine.sweep(), h.engine.sweep()]);
      await h.drain();
    };

    // As a server that stopped before it told it left the run.
    await h.db.getRepository(WorkflowRun).update({ id: run.id }, { startDueAt: new Date(h.clock.now - 600_000), startToldAt: null });
    await sweeps();
    expect(told).toEqual(["running", "failed", "running"]);

    const runner = h.db.createQueryRunner();
    const row = async (): Promise<Record<string, unknown>> => (await runner.query(`SELECT * FROM "workflow_runs" WHERE "id" = $1`, [run.id]) as Array<Record<string, unknown>>)[0]!;
    const index = async (): Promise<string[]> => (await runner.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'IDX_workflow_runs_start_untold'`) as Array<{ indexdef: string }>).map(({ indexdef }) => indexdef);
    const migration = new AddRunStartNotice1797401300000();
    try {
      const { startDueAt, startToldAt, ...rest } = await row();
      expect([startDueAt, startToldAt]).toEqual([expect.any(Date), expect.any(Date)]);
      await migration.down(runner);
      expect([await row(), await index()]).toEqual([rest, []]);
      await migration.up(runner);
      expect(await row()).toEqual({ ...rest, startDueAt: null, startToldAt: null });
      expect((await index())[0]).toContain(`WHERE (("startDueAt" IS NOT NULL) AND ("startToldAt" IS NULL))`);
    } finally {
      await runner.release();
    }
    // It was begun by a server that kept none of this: nobody hears of it again.
    await sweeps();
    expect(told).toHaveLength(3);
  });
});

describe("[TC-PDAUTO-504] a pick that goes round the hosts, on PostgreSQL", () => {
  it("[TC-PDAUTO-504] reads its turns from the picks before it, a dry run's left out, and without an order takes the first host", async () => {
    const hosts: string[] = [randomUUID(), randomUUID()];
    const view = (id: string) => ({
      id, label: id, online: true, enabled: true, tags: [], reportedAt: null,
      sessions: [{ name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: { state: "shell", source: "process" }, automation: { enabled: true, enabledFrom: "session", lease: null, pending: null } }],
    });
    const h = await harness(async () => answer("{}"), {
      hosts: { list: async () => hosts.map(view), getView: async (_organizationId: string, id: string) => view(id), getById: async () => ({ organizationId: ORG }), heartbeatReceivedAt: () => null } as unknown as EngineDependencies["hosts"],
      dispatch: {
        lease: async () => ({ leaseId: randomUUID(), expiresAt: new Date(Date.now() + 60_000).toISOString() }),
        releaseLease: async () => ({ released: true }), leasesOfRun: async () => [], renewLease: async () => undefined, setRunTags: async () => false,
      } as unknown as EngineDependencies["dispatch"],
    });
    const save = async (config: Json): Promise<string> => (await h.service.create(ORG, OWNER, definition([{ id: "pick", type: "session.pick", config: { want: "shell", ...config } }], [["start", "pick"]]))).id;
    const go = async (workflowId: string, dryRun = false): Promise<number> => {
      h.clock.now += 60_000;
      const { id } = await h.service.runManual(ORG, workflowId, OWNER, {}, { dryRun });
      await h.settle();
      return hosts.indexOf(String((await h.steps(id)).get("pick")?.output?.hostId));
    };
    const [round, listed] = [await save({ order: "leastRecent" }), await save({})];
    expect([await go(round), await go(round), await go(round, true), await go(round), await go(round)]).toEqual([0, 1, 0, 0, 1]);
    expect([await go(listed), await go(listed)]).toEqual([0, 0]);
  });
});

describe("[TC-PDAUTO-606] a pick that waits, on PostgreSQL", () => {
  it("[TC-PDAUTO-606] writes what it did not take again only when that changed, though jsonb gives its keys back in another order", async () => {
    const host = randomUUID();
    const state = { now: "busy" };
    const view = () => ({
      id: host, label: "build-1", online: true, enabled: true, tags: [], reportedAt: null,
      // What PostgreSQL refuses and what a cut could split, in the name a host reports.
      sessions: [{ name: `a\u0000${"x".repeat(62)}🚀yz\ud83d`, backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: { state: state.now, source: "process" }, automation: { enabled: true, enabledFrom: "session", lease: null, pending: null } }],
    });
    const h = await harness(async () => answer("{}"), {
      hosts: { list: async () => [view()], getView: async () => view(), getById: async () => ({ organizationId: ORG }), heartbeatReceivedAt: () => null } as unknown as EngineDependencies["hosts"],
    });
    const workflow = await h.service.create(ORG, OWNER, definition([{ id: "pick", type: "session.pick", config: { want: "shell" } }], [["start", "pick"]]));
    const { id } = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.settle();
    const pick = async (): Promise<WorkflowStep> => (await h.steps(id)).get("pick")!;
    const first = await pick();
    const session = { name: `a${"x".repeat(62)}🚀…`, reason: "state", state: "busy" };
    expect([first.status, first.output]).toEqual(["waiting", { skipped: [{ hostId: host, hostLabel: "build-1", reason: "no-session", sessions: [session] }] }]);

    let written = 0;
    const steps = h.db.getRepository(WorkflowStep);
    const update = steps.update.bind(steps);
    steps.update = async (criteria, patch) => {
      if ("output" in patch) written += 1;
      return update(criteria, patch);
    };
    const beat = async (): Promise<void> => {
      await h.engine.noteHostEvent({ type: "host.heartbeat", hostId: host });
      await h.settle();
    };
    for (let beats = 0; beats < 3; beats += 1) await beat();
    expect([(await pick()).wakes > first.wakes, written]).toEqual([true, 0]);
    state.now = "idle";
    await beat();
    await beat();
    expect([written, (await pick()).output]).toEqual([1, { skipped: [{ hostId: host, hostLabel: "build-1", reason: "no-session", sessions: [{ ...session, state: "idle" }] }] }]);
  });
});

describe("[TC-PDAUTO-424] an agent.run's place on its host, on PostgreSQL", () => {
  const JOB_HOST = "11111111-1111-4111-8111-111111111111";
  const flow = (): Json => definition([{ id: "work", type: "agent.run", config: { hostId: JOB_HOST, prompt: "Fix it", timeLimitMinutes: 60 } }], [["start", "work"]]);
  const view = { id: JOB_HOST, label: "build-1", online: true, enabled: true, tags: [], os: "linux", agentVersion: "0.1.60", capabilities: [], resource: { cpuPct: 5, memPct: 20, load1: 0.1 }, sessions: [] };

  async function started(): Promise<Harness & { host: FakeHost; hear(): Promise<void>; places(): Promise<AutomationSlot[]> }> {
    const host = new FakeHost();
    const h = await harness(async () => answer("{}"), {
      jobs: host.port,
      hosts: { list: async () => [], getView: async () => view as never, getById: async (id: string) => (id === JOB_HOST ? ({ id, organizationId: ORG } as never) : null), heartbeatReceivedAt: () => null },
    });
    const hear = async (): Promise<void> => {
      await h.drain();
      for (const state of host.outbox.splice(0)) await h.engine.agentRuns.take(JOB_HOST, state);
      await h.drain();
    };
    return Object.assign(h, { host, hear, places: () => h.db.getRepository(AutomationSlot).findBy({ kind: "job" }) });
  }

  it("[TC-PDAUTO-424] starts, has one place while it works, and gives it back once", async () => {
    const h = await started();
    const workflow = await h.service.create(ORG, OWNER, flow());
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.hear();
    const step = (await h.steps(run.id)).get("work");
    expect(step).toMatchObject({ status: "waiting", code: null });
    expect(h.host.starts).toHaveLength(1);
    expect(await h.places()).toMatchObject([{ id: step?.dispatchId, holderId: step?.id, hostId: JOB_HOST, resource: `host:${JOB_HOST}:job#0` }]);
    // ⚠ A HOST'S WORDS WITH WHAT POSTGRESQL REFUSES: a NUL and half a character, in each field that is kept.
    h.host.end(step?.dispatchId ?? "", { exitCode: 1, stdout: "", stderr: "bad \u0000 end \ud83d", message: "m\u0000" });
    h.host.outbox.push(...h.host.outbox);
    await h.hear();
    expect((await h.steps(run.id)).get("work")).toMatchObject({ status: "failed", code: "AGENT_RUN_NO_RESULT", output: { jobId: step?.dispatchId } });
    expect(await h.places()).toEqual([]);
  });

  it("[TC-PDAUTO-424] a start the host refuses with words PostgreSQL would not keep still ends the step", async () => {
    const h = await started();
    h.host.refuse = "COMMAND\u0000_GONE";
    const workflow = await h.service.create(ORG, OWNER, flow());
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.hear();
    expect((await h.steps(run.id)).get("work")).toMatchObject({ status: "failed", code: expect.stringMatching(/GONE$/), message: "Nothing was started on the host: refused" });
    expect(await h.places()).toEqual([]);
  });

  it("[TC-PDAUTO-428] the next run of a workflow that runs one at a time waits until the cancelled one's job is gone", async () => {
    const h = await started();
    const workflow = await h.service.create(ORG, OWNER, { ...flow(), concurrency: { maxRuns: 1, group: "folder", mode: "exclusive" } });
    const first = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.hear();
    const second = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.engine.cancel(await h.run(first.id), { id: OWNER.id, name: OWNER.name });
    await h.drain();
    expect((await h.run(second.id)).status).toBe("queued");
    await h.hear();
    expect((await h.steps(first.id)).get("work")).toMatchObject({ status: "cancelled", code: "RUN_ENDED" });
    expect((await h.run(second.id)).status).toBe("running");
    await h.engine.cancel(await h.run(second.id), { id: OWNER.id, name: OWNER.name });
    await h.hear();
  });

  it("[TC-PDAUTO-430] a continued run starts no Claude beside one that was not seen gone, until its host says that it is", async () => {
    const h = await started();
    const workflow = await h.service.create(ORG, OWNER, flow());
    const first = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.hear();
    h.host.ability = "away";
    await h.engine.cancel(await h.run(first.id), { id: OWNER.id, name: OWNER.name });
    await h.drain();
    // [TC-PDAUTO-429] The time of a row is kept as finely as it is compared here.
    expect((await h.steps(first.id)).get("work")).toMatchObject({ status: "cancelled", code: "JOB_STOP_UNCONFIRMED" });
    h.host.comeBack();
    h.host.stubborn = true;
    const next = await h.service.continueRun(ORG, first.id, OWNER, { nodeId: "work", confirm: true });
    await h.hear();
    expect((await h.steps(next.id)).get("work")).toMatchObject({ status: "waiting", dispatchId: null, output: { heldFor: "earlier" } });
    h.host.stubborn = false;
    await h.engine.agentRuns.ready(JOB_HOST);
    await h.hear();
    expect((await h.steps(first.id)).get("work")?.output?.goneAt).toBeString();
    expect((await h.steps(next.id)).get("work")?.dispatchId).toBe(h.host.starts[1]?.jobId ?? "");
    expect(h.host.running).toBe(1);
    await h.engine.cancel(await h.run(next.id), { id: OWNER.id, name: OWNER.name });
    await h.hear();
  });

  it("[TC-PDAUTO-431] automation turned on again wakes a step of that organization that waited for its host", async () => {
    const h = await started();
    h.host.ability = "away";
    const workflow = await h.service.create(ORG, OWNER, flow());
    const run = await h.service.runManual(ORG, workflow.id, OWNER, {});
    await h.hear();
    h.host.comeBack();
    await h.engine.automationResumed(randomUUID());
    await h.hear();
    expect(h.host.starts).toHaveLength(0);
    await h.engine.automationResumed(ORG);
    await h.hear();
    expect((await h.steps(run.id)).get("work")?.dispatchId).toBe(h.host.starts[0]?.jobId ?? "");
    await h.engine.cancel(await h.run(run.id), { id: OWNER.id, name: OWNER.name });
    await h.hear();
  });

  it("[TC-PDAUTO-424] the migration lets a job have a place, goes down with jobs in place and up again, and touches no other place", async () => {
    const db = await newMigrated("pdmux_job_slots");
    const runner = db.createQueryRunner();
    const migration = new AllowJobSlots1797400700000();
    const kinds = async (): Promise<string[]> => {
      const [row] = await runner.query(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'CHK_automation_slots_kind' AND conrelid = 'automation_slots'::regclass`) as Array<{ definition: string }>;
      return [...(row?.definition ?? "").matchAll(/'([a-z]+)'/g)].map((match) => match[1] ?? "");
    };
    const put = (kind: string, name: string, holder: string): Promise<unknown> =>
      runner.query(`INSERT INTO "automation_slots" ("resource", "organizationId", "hostId", "kind", "holderId", "expiresAt") VALUES ($1, 'org', $2, $3, $4, now())`, [name, JOB_HOST, kind, holder]);
    const rows = (): Promise<unknown[]> => runner.query(`SELECT * FROM "automation_slots" WHERE "kind" <> 'job' ORDER BY "resource"`);
    try {
      // Read from the database, not from how the migrations ended.
      expect(await kinds()).toEqual(["dispatch", "lease", "flow", "job"]);
      const holder = randomUUID();
      // The same step may hold a command's place and a job's: only the resource is unique.
      for (const kind of ["dispatch", "lease", "flow", "job"]) await put(kind, `one-${kind}`, holder);
      const unique = await runner.query(`SELECT indexdef FROM pg_indexes WHERE tablename = 'automation_slots' AND indexdef LIKE 'CREATE UNIQUE%' ORDER BY indexname`) as Array<{ indexdef: string }>;
      expect(unique.map((index) => /\((.*)\)/.exec(index.indexdef)?.[1])).toEqual(['resource', "id"]);
      const others = await rows();
      expect(others).toHaveLength(3);
      await migration.down(runner);
      expect(await kinds()).toEqual(["dispatch", "lease", "flow"]);
      expect(await runner.query(`SELECT "kind" FROM "automation_slots" WHERE "kind" = 'job'`)).toEqual([]);
      expect(await rows()).toEqual(others);
      await expect(put("job", "refused", holder)).rejects.toThrow("CHK_automation_slots_kind");
      await migration.up(runner);
      expect(await kinds()).toEqual(["dispatch", "lease", "flow", "job"]);
      expect(await rows()).toEqual(others);
      await put("job", "taken", holder);
    } finally {
      await runner.release();
      await db.destroy();
    }
  });
});

it("[TC-PDAUTO-710] two PostgreSQL connections cannot claim different sessions past one workflow's host limit", async () => {
  const db = await migrated();
  const slots = new AutomationSlots(db, db.getRepository(AutomationSlot));
  const hostId = randomUUID();
  const workflowId = randomUUID();
  const claims = Array.from({ length: 8 }, () => ({
    organizationId: ORG, hostId, holderId: randomUUID(), kind: "lease" as const,
    resource: `lease:${hostId}/tmux/${randomUUID()}`, runId: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
  }));
  try {
    const limit = { workflowId, maxPerHost: 2, carrying: true };
    const results = await Promise.allSettled(claims.map((claim) => slots.claim([claim], limit)));
    expect(results.filter((result) => result.status === "fulfilled" && result.value)).toHaveLength(2);
    for (const result of results) if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "SESSION_HOST_LIMIT" });
    expect(await slots.fullPickHosts(limit)).toEqual(new Map([[hostId, "held"]]));
  } finally {
    for (const claim of claims) await slots.release(claim.holderId);
  }
});
