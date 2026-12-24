/**
 * The engine with nothing but issue trackers around it, for the issue queue's specs: no hosts, no
 * sessions, and a GitHub and a Jira that refuse what the real ones refuse.
 */
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataSource } from "typeorm";

import { WORKFLOW_SCHEMA } from "@pdmux/core";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressRequest, EgressResponse } from "../http-connections/http-egress";
import { FLOW_ADVANCE_JOB, FLOW_START_JOB, FLOW_STEP_JOB, WorkflowEngine, type EngineDependencies, type WorkflowNotice } from "./workflow-engine";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService, type WorkflowActor } from "./workflows.service";

export type Json = Record<string, unknown>;

export const ORG = "personal:owner";
export const OWNER: WorkflowActor = { id: "owner", name: "Owner", canManage: true };
export const MIN = 60_000;

/** What the trackers hold of an issue; times are epoch ms. */
export interface FakeIssue {
  key: string;
  created: number;
  updated: number;
  labels?: string[];
  /** GitHub's word for what the author is to the repository; it is on every issue it answers with. */
  association?: "OWNER" | "MEMBER" | "COLLABORATOR" | "CONTRIBUTOR" | "FIRST_TIME_CONTRIBUTOR" | "FIRST_TIMER" | "MANNEQUIN" | "NONE";
  assignees?: string[];
  pullRequest?: boolean;
  closed?: boolean;
  /** When its status last changed (Jira). */
  statusChanged?: number;
}

export interface Sent {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Json;
}

/** `headers`: what an answer carries beside its type, as a tracker that limits its caller sends. */
export type Answer = { status: number; json?: unknown; headers?: Record<string, string> };
const REPO = "/repos/acme/app";

/** GitHub's list: 30 to a page as asked, sorted by creation, `since` by the last change, pull requests among the issues. */
export class FakeGithub {
  issues: FakeIssue[] = [];
  /** The repository's events; it answers with them newest first. A pull request has them too. */
  events: Array<{ event: string; at: number; key: string; label?: string }> = [];
  readonly sent: Sent[] = [];
  /** Whether the connection may write: without it GitHub answers 200 and changes nobody's assignment. */
  mayWrite = true;
  /** How long a request is on its way before it is answered; none is at once. */
  onItsWay: ((sent: Sent) => Promise<void>) | null = null;
  constructor(readonly now: () => number) {}

  add(number: number, created: number, extra: Partial<FakeIssue> = {}): FakeIssue {
    const issue = { key: `acme/app#${number}`, created, updated: created, ...extra };
    this.issues.push(issue);
    return issue;
  }

  wire(issue: FakeIssue): Json {
    const number = Number(issue.key.split("#")[1]);
    return {
      number, title: `Issue ${number}`, body: "", html_url: `https://github.com/acme/app/issues/${number}`, state: issue.closed ? "closed" : "open", user: { login: "octo" }, author_association: issue.association ?? "NONE",
      labels: (issue.labels ?? []).map((name) => ({ name })), assignees: (issue.assignees ?? []).map((login) => ({ login })),
      created_at: new Date(issue.created).toISOString().replace(".000Z", "Z"), updated_at: new Date(issue.updated).toISOString().replace(".000Z", "Z"),
      ...(issue.pullRequest ? { pull_request: { url: "x" } } : {}),
    };
  }

  answer(sent: Sent): Answer {
    if (sent.method === "GET" && sent.path === `${REPO}/issues`) {
      const size = Number(sent.query.get("per_page") ?? "30");
      const page = Number(sent.query.get("page") ?? "1");
      const since = sent.query.has("since") ? Date.parse(sent.query.get("since") ?? "") : 0;
      if (Number.isNaN(since)) return { status: 422, json: { message: "since is not a time" } };
      const labels = sent.query.get("labels")?.split(",") ?? [];
      const side = sent.query.get("direction") === "asc" ? 1 : -1;
      const listed = this.issues
        .filter((issue) => !issue.closed && issue.updated >= since && labels.every((label) => issue.labels?.includes(label)))
        .sort((a, b) => side * (a.created - b.created));
      return { status: 200, json: listed.slice((page - 1) * size, page * size).map((issue) => this.wire(issue)) };
    }
    if (sent.method === "GET" && sent.path === `${REPO}/issues/events`) {
      const size = Number(sent.query.get("per_page") ?? "30");
      const page = Number(sent.query.get("page") ?? "1");
      const told = [...this.events].sort((a, b) => b.at - a.at).slice((page - 1) * size, page * size);
      return {
        status: 200,
        json: told.map((each) => {
          const issue = this.issues.find((one) => one.key === each.key);
          return { event: each.event, created_at: new Date(each.at).toISOString(), ...(each.label ? { label: { name: each.label } } : {}), issue: issue ? this.wire(issue) : { number: 0 } };
        }),
      };
    }
    const number = /\/issues\/(\d+)$/.exec(sent.path)?.[1];
    const issue = this.issues.find((each) => each.key === `acme/app#${number}`);
    if (!issue) return { status: 404, json: { message: "Not Found" } };
    if (sent.method === "PATCH" && this.mayWrite && Array.isArray(sent.body.assignees)) {
      issue.assignees = sent.body.assignees.map(String);
      issue.updated = this.now();
    }
    return { status: 200, json: this.wire(issue) };
  }
}

/**
 * Jira's search. ⚠ A KEY IT DOES NOT HAVE MAKES IT REFUSE THE WHOLE QUERY, as it documents for `key = X`; for
 * `key NOT IN (X)` this is the worst it could do, so a query that survives here survives either answer.
 * It returns only the fields asked for and no more than the page asked for, and says there is more with a token.
 */
export class FakeJira {
  issues: FakeIssue[] = [];
  readonly sent: Sent[] = [];
  /** The most it puts in one page, whatever is asked: Cloud says it may answer with fewer. */
  pageMax = 100;
  /** The project does not allow an issue without an assignee. */
  needsAssignee = false;
  /** It says yes to an assignment and does not do it. */
  ignoresAssignee = false;
  constructor(readonly now: () => number, readonly cloud = true) {}

  add(number: number, created: number, extra: Partial<FakeIssue> = {}): FakeIssue {
    const issue = { key: `OPS-${number}`, created, updated: created, ...extra };
    this.issues.push(issue);
    return issue;
  }

  /** As Jira writes a time: its offset without a colon. */
  static time(at: number): string {
    return new Date(at).toISOString().replace("Z", "+0000");
  }

  wire(issue: FakeIssue, fields: string[]): Json {
    const person = issue.assignees?.[0];
    const all: Json = {
      summary: `Issue ${issue.key}`, description: null, labels: issue.labels ?? [], status: { name: "To Do" }, reporter: { displayName: "Ana" },
      created: FakeJira.time(issue.created), updated: FakeJira.time(issue.updated),
      assignee: person === undefined ? null : this.cloud ? { accountId: person, displayName: person } : { name: person, displayName: person },
    };
    return { id: issue.key.replace(/\D/g, ""), key: issue.key, fields: Object.fromEntries(fields.filter((field) => field in all).map((field) => [field, all[field]])) };
  }

  /** ⚠ `labels not in (…)` IS NOT TRUE OF AN ISSUE WITHOUT A LABEL, as Atlassian documents for every empty field. */
  private labelled(jql: string, issue: FakeIssue): boolean {
    const has = issue.labels ?? [];
    const out = /labels not in \(([^)]*)\)/.exec(jql)?.[1]?.split(", ").map((label) => label.slice(1, -1));
    if (!out) return true;
    return has.length === 0 ? /labels is EMPTY OR labels not in/.test(jql) : !out.some((label) => has.includes(label));
  }

  private matches(jql: string, issue: FakeIssue): boolean {
    if (!this.labelled(jql, issue)) return false;
    const within = (minutes: string | undefined, at: number | undefined): boolean => at !== undefined && at >= this.now() - Number(minutes) * MIN;
    const recent = /\(created >= "-(\d+)m" OR status CHANGED AFTER "-(\d+)m"\)/.exec(jql);
    if (recent) return within(recent[1], issue.created) || within(recent[2], issue.statusChanged);
    const created = /created >= "-(\d+)([md])"/.exec(jql);
    // A relative time is cut to the minute, so Jira may answer with an issue up to a minute older.
    return created ? issue.created >= Math.floor((this.now() - Number(created[1]) * (created[2] === "d" ? 1_440 : 1) * MIN) / MIN) * MIN : true;
  }

  answer(sent: Sent): Answer {
    const search = sent.path.endsWith("/search/jql") || sent.path.endsWith("/search");
    if (search) {
      const jql = String(sent.body.jql ?? sent.query.get("jql") ?? "");
      const gone = (jql.match(/\b[A-Z][A-Z0-9_]*-\d+\b/g) ?? []).find((key) => !this.issues.some((issue) => issue.key === key));
      if (gone) return { status: 400, json: { errorMessages: [`An issue with key '${gone}' does not exist for field 'key'.`] } };
      const fields = Array.isArray(sent.body.fields) ? sent.body.fields.map(String) : (sent.query.get("fields") ?? "").split(",");
      const from = Number(sent.body.nextPageToken ?? sent.query.get("startAt") ?? 0);
      const size = Math.min(this.pageMax, Number(sent.body.maxResults ?? sent.query.get("maxResults") ?? 50));
      const side = jql.includes("ORDER BY created DESC") ? -1 : 1;
      const found = this.issues.filter((issue) => this.matches(jql, issue)).sort((a, b) => side * (a.created - b.created));
      const page = found.slice(from, from + size);
      const more = from + size < found.length;
      return { status: 200, json: { issues: page.map((issue) => this.wire(issue, fields)), ...(this.cloud ? (more ? { nextPageToken: String(from + size) } : { isLast: true }) : { startAt: from, total: found.length }) } };
    }
    const [, key, rest] = /\/issue\/([^/]+)(\/.*)?$/.exec(sent.path) ?? [];
    const issue = this.issues.find((each) => each.key === key);
    if (!issue) return { status: 404, json: { errorMessages: ["Issue does not exist or you do not have permission to see it."] } };
    if (sent.method === "PUT" && rest === "/assignee") {
      const who = this.cloud ? sent.body.accountId : sent.body.name;
      if (who === undefined) return { status: 400, json: { errorMessages: ["No assignee given"] } };
      if (who === null && this.needsAssignee) return { status: 400, json: { errors: { assignee: "Issues must be assigned." } } };
      if (!this.ignoresAssignee) issue.assignees = who === null ? [] : [String(who)];
      issue.updated = this.now();
      return { status: 204 };
    }
    return { status: 200, json: this.wire(issue, (sent.query.get("fields") ?? "").split(",")) };
  }
}

export interface IssueHarness {
  db: DataSource;
  engine: WorkflowEngine;
  /** A worker starting with the same database, no in-memory state and the current authority. */
  newEngine(overrides?: Partial<EngineDependencies>): WorkflowEngine;
  service: WorkflowsService;
  clock: { now: number };
  github: FakeGithub;
  jira: FakeJira;
  notes: WorkflowNotice[];
  /** Runs what is due, and the trackers' answers with what follows them. */
  settle(): Promise<void>;
  start(workflowId: string, options?: { subject?: string; dryRun?: boolean }): Promise<string>;
  run(id: string): Promise<WorkflowRun>;
  step(runId: string, nodeId: string): Promise<WorkflowStep | undefined>;
  output(runId: string, nodeId?: string): Promise<Json>;
  /** Answers the run's question (`queueFlow`'s `hold`) with one of its options. */
  answer(runId: string, option: string): Promise<void>;
}

let schema: Promise<{ root: string; file: string }> | null = null;
const open: Array<{ db: DataSource; root: string }> = [];

function schemaFile(): Promise<{ root: string; file: string }> {
  schema ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), "pdmux-issue-flow-schema-"));
    const file = join(root, "schema.sqlite");
    const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: file, entities: APP_ENTITIES, synchronize: true });
    await db.initialize();
    await db.destroy();
    return { root, file };
  })();
  return schema;
}

/** For `afterEach`. */
export async function closeHarnesses(): Promise<void> {
  for (const { db, root } of open.splice(0)) {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  }
}

/** For `afterAll`. */
export async function dropSchema(): Promise<void> {
  if (schema) await rm((await schema).root, { recursive: true, force: true });
  schema = null;
}

export function tracker(kind: "github" | "jira", cloud: boolean): ResolvedConnection {
  return {
    id: randomUUID(), name: kind, target: { origin: kind === "github" ? "https://api.github.com" : "https://acme.atlassian.net", basePath: "" },
    methods: kind === "github" ? ["GET", "POST", "PATCH", "DELETE"] : ["GET", "POST", "PUT"],
    headers: {}, internal: false, kind, deployment: kind === "jira" ? (cloud ? "cloud" : "datacenter") : null, siteUrl: null,
  };
}

async function sqliteCopy(): Promise<DataSource> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-issue-flow-"));
  const database = join(root, "test.sqlite");
  await copyFile((await schemaFile()).file, database);
  const db = createAppDataSource({
    type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database, entities: APP_ENTITIES, synchronize: false,
    prepareDatabase: (raw: { pragma: (source: string) => unknown }) => {
      raw.pragma("synchronous = OFF");
      raw.pragma("journal_mode = MEMORY");
    },
  });
  await db.initialize();
  open.push({ db, root });
  return db;
}

/** `db` is a database of the caller's own (a PostgreSQL one, with the tables in it); without it a new SQLite file. */
export async function issueHarness(options: { cloud?: boolean; db?: DataSource } = {}): Promise<IssueHarness> {
  const db = options.db ?? await sqliteCopy();
  const clock = { now: Date.parse("2026-12-09T00:00:00Z") };
  const now = (): number => clock.now;
  const github = new FakeGithub(now);
  const jira = new FakeJira(now, options.cloud !== false);
  const connections = new Map([["github", tracker("github", true)], ["jira", tracker("jira", options.cloud !== false)]]);
  const http = async (request: EgressRequest): Promise<EgressResponse> => {
    const sent: Sent = { method: request.method, path: request.url.pathname, query: request.url.searchParams, body: request.body ? (JSON.parse(String(request.body)) as Json) : {} };
    const to = request.url.hostname === "api.github.com" ? github : jira;
    to.sent.push(sent);
    if (to === github) await github.onItsWay?.(sent);
    const { status, json, headers } = to.answer(sent);
    return { status, headers: { "content-type": "application/json", ...headers }, body: Buffer.from(json === undefined ? "" : JSON.stringify(json)), truncated: false, address: "203.0.113.1" };
  };

  const repos = {
    workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun),
    steps: db.getRepository(WorkflowStep), notifyMemory: db.getRepository(WorkflowNotifyMemory),
  };
  const jobs: Array<{ name: string; payload: Json; dueAt: number }> = [];
  const keys = new Set<string>();
  const deps = {
    repos,
    slots: new AutomationSlots(db, db.getRepository(AutomationSlot), now),
    // No step of these flows works on a host or a session: reaching one is a mistake in the flow.
    dispatch: {} as unknown as EngineDependencies["dispatch"],
    hosts: { list: async () => [], getView: async () => { throw new Error("no hosts here"); }, getById: async () => null, heartbeatReceivedAt: () => null },
    exec: { run: async () => { throw new Error("no hosts here"); } },
    settings: { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: false }) },
    authority: { ceilingFor: async () => "admin" as const },
    queue: {
      enqueue: async (name: string, payload: Json, jobOptions?: { deduplicationKey?: string; delayMs?: number }) => {
        if (jobOptions?.deduplicationKey) {
          if (keys.has(jobOptions.deduplicationKey)) return;
          keys.add(jobOptions.deduplicationKey);
        }
        jobs.push({ name, payload, dueAt: clock.now + (jobOptions?.delayMs ?? 0) });
      },
      schedule: async () => undefined,
      unschedule: async () => undefined,
    },
    flags: { workflows: async () => true, automation: async () => true },
    connections: { resolve: async (_organizationId: string, name: string) => connections.get(name) ?? null },
    http,
    audit: () => undefined,
    now,
  } as unknown as EngineDependencies;
  const engine = new WorkflowEngine(deps);
  const notes: WorkflowNotice[] = [];
  engine.setPorts({ notifier: { notify: async (notice: WorkflowNotice) => { notes.push(notice); } } });
  const service = new WorkflowsService(repos, engine, now);

  const drain = async (): Promise<void> => {
    for (let ran = 0; ; ran++) {
      const index = jobs.findIndex((job) => job.dueAt <= clock.now);
      const job = index < 0 ? undefined : jobs.splice(index, 1)[0];
      if (!job) return;
      if (ran > 2_000) throw new Error("The queue did not settle");
      if (job.name === FLOW_START_JOB) await engine.start(job.payload as never);
      else if (job.name === FLOW_ADVANCE_JOB) await engine.advance(job.payload as never);
      else if (job.name === FLOW_STEP_JOB) await engine.step(job.payload as never);
    }
  };
  const made: IssueHarness = {
    db, engine, service, clock, github, jira, notes,
    newEngine: (overrides) => new WorkflowEngine({ ...deps, ...overrides }),
    async settle() {
      await drain();
      // A tracker's answer is written off the job; its wake is queued after it.
      for (let tries = 0; tries < 1_000; tries++) {
        if (jobs.some((job) => job.dueAt <= clock.now)) await drain();
        else if ((await repos.steps.countBy({ status: "waiting", wakeKind: "http" })) === 0) return;
        else await Bun.sleep(1);
      }
      throw new Error("A tracker's answer never came");
    },
    async start(workflowId, startOptions = {}) {
      const run = await service.runManual(ORG, workflowId, OWNER, {}, {
        allowDisabled: true,
        ...(startOptions.dryRun ? { dryRun: true } : {}), ...(startOptions.subject ? { subject: { key: startOptions.subject, url: null } } : {}),
      });
      await made.settle();
      return run.id;
    },
    run: (id) => repos.runs.findOneOrFail({ where: { id } }),
    async step(runId, nodeId) {
      return (await repos.steps.findOne({ where: { runId, nodeId } })) ?? undefined;
    },
    async output(runId, nodeId = "find") {
      return ((await made.step(runId, nodeId))?.output ?? {}) as Json;
    },
    async answer(runId, option) {
      const approval = (await service.pendingApprovals(ORG, OWNER)).find((each) => each.runId === runId);
      if (!approval) throw new Error("The run asks nothing");
      await service.decide(ORG, approval.stepId, OWNER, option);
      await made.settle();
    },
  };
  return made;
}

const at = { x: 0, y: 0 };

export function definition(nodes: Json[], edges: Array<[string, string, string?]>, extra: Json = {}): Json {
  return {
    schema: WORKFLOW_SCHEMA, name: "Flow", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, ...nodes.map((node) => ({ position: at, config: {}, ...node }))],
    edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when: when ?? "success" })),
    ...extra,
  };
}

/**
 * Finds an issue and asks a person how the run ends: `go` succeeds, `fail` fails, `hand` hands it over. The run is open, and
 * holds its issue, until it is answered. `cleanup`: steps after a clean-up entry.
 */
export function queueFlow(find: Json, options: { name?: string; kind?: "github" | "jira"; cleanup?: Json[] } = {}): Json {
  const kind = options.kind ?? "github";
  const cleanup = options.cleanup ?? [];
  return definition(
    [
      { id: "find", type: "issue.find", config: { connection: kind, ...(kind === "github" ? { project: "acme/app" } : {}), ...find } },
      { id: "hold", type: "approval", config: { title: "How does it end?", options: [{ id: "go", label: "Go" }, { id: "fail", label: "Fail" }, { id: "hand", label: "Hand over" }] } },
      { id: "well", type: "condition", config: { left: "a", op: "exists" } },
      { id: "broken", type: "http.request", config: { connection: "nobody", method: "GET", path: "/" } },
      { id: "over", type: "handoff", config: { message: "Yours" } },
      { id: "idle", type: "notify", config: { title: "Nothing" } },
      ...(cleanup.length > 0 ? [{ id: "clean", type: "cleanup.start", config: { timeoutSec: 1_800 } }, ...cleanup] : []),
    ],
    [
      ["start", "find"], ["find", "hold", "found"], ["find", "idle", "none"], ["hold", "well", "go"], ["hold", "broken", "fail"], ["hold", "over", "hand"],
      ...cleanup.map((node, index): [string, string] => [index === 0 ? "clean" : String(cleanup[index - 1]?.id), String(node.id)]),
    ],
    { name: options.name ?? "Queue" },
  );
}
