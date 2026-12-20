import { afterAll, afterEach } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { agentJobStartSchema, agentJobStateSchema, type AgentJobStart, type AgentJobState } from "@pdmux/protocol";
import type { DataSource } from "typeorm";

import type { HostView } from "../hosts/host-view";
import type { AgentRunDeps } from "./agent-run-jobs";
import { cleanEngineRuns } from "./engine-run.fixture";
import { engineFlow, engineHarness, HOST, type EngineHarness } from "./engine.fixture";
import { dropSchema } from "./issue-flow.fixture";

type Json = Record<string, unknown>;

/** When the fake host says a job started, in its own unit: seconds. */
export const START_SEC = Date.parse("2026-12-16T00:00:01Z") / 1000;

/** What Claude Code 2.1.352 printed for one prompt on 2026-12-18, with ids, names and paths replaced. */
export const STREAM = readFileSync(join(__dirname, "fixtures", "agent-run-stream.jsonl"), "utf8");
/** The same cut short: all but its last line, the result. */
export const CUT_STREAM = `${STREAM.trimEnd().split("\n").slice(0, -1).join("\n")}\n`;
/** How long a server does not notice that a host is away: 10 to 15 s when it was measured (2026-12-18). */
export const NOTICED_AFTER_MS = 15_000;
export const RUN_CONVERSATION = /"session_id":"([0-9a-f-]{36})"/.exec(STREAM)?.[1] ?? "";

/**
 * A host as the agent's jobs are (`docs/CONTRACTS.md` C6-9): one name starts one job, the output comes with the end only,
 * a `jobStop` is answered when the job is gone, and what is written while the connection dies is lost. A job that was stopped
 * carries what it printed, and the CLI ends with 143 on the SIGTERM.
 */
export class FakeHost {
  ability: "jobs" | "none" | "away" = "jobs";
  /** Since when it has been gone (`leave`): it hears nothing at once, and is seen to be away only later. */
  private leftAt: number | null = null;
  /** The harness's clock, read without moving it. */
  now: () => number = () => 0;
  /** The next frames are lost, as on a socket that is already dead. */
  deaf = false;
  /** A job's processes do not end. */
  stubborn = false;
  /** What a job had printed when it was stopped. */
  printed = CUT_STREAM;
  refuse: string | null = null;
  readonly frames: Array<{ type: "jobStart" | "jobStop" | "jobCheck"; id: string }> = [];
  readonly starts: AgentJobStart[] = [];
  readonly jobs = new Map<string, AgentJobState>();
  outbox: AgentJobState[] = [];

  readonly port: AgentRunDeps["jobs"] = {
    ability: () => this.seen,
    streams: () => true,
    start: (_hostId, job) => this.hear("jobStart", job.jobId, () => this.onStart(agentJobStartSchema.parse(job))),
    stop: (_hostId, jobId) => this.hear("jobStop", jobId, () => this.onStop(jobId)),
    check: (_hostId, ids) => { for (const id of ids) this.hear("jobCheck", id, () => this.say(id)); },
  };

  private hear(type: "jobStart" | "jobStop" | "jobCheck", id: string, then: () => void): boolean {
    if (this.seen !== "jobs") return false;
    this.frames.push({ type, id });
    if (!this.deaf && this.leftAt === null) then();
    return true;
  }

  private get seen(): FakeHost["ability"] {
    return this.leftAt !== null && this.now() >= this.leftAt + NOTICED_AFTER_MS ? "away" : this.ability;
  }

  /** The host goes away without a word. */
  leave(): void {
    this.leftAt = this.now();
  }

  comeBack(): void {
    [this.ability, this.deaf, this.leftAt] = ["jobs", false, null];
  }

  state(jobId: string, fields: Partial<AgentJobState>): AgentJobState {
    return agentJobStateSchema.parse({ jobId, state: "unknown", exitCode: null, startedAt: null, endedAt: null, timedOut: false, stdout: "", stderr: "", truncated: false, code: null, message: "", ...fields });
  }

  private onStart(job: AgentJobStart): void {
    if (!this.jobs.has(job.jobId)) {
      if (this.refuse) return void this.outbox.push(this.state(job.jobId, { code: this.refuse, message: "refused" }));
      this.starts.push(job);
      this.jobs.set(job.jobId, this.state(job.jobId, { state: "running", startedAt: START_SEC }));
    }
    this.say(job.jobId);
  }

  private onStop(id: string): void {
    const job = this.jobs.get(id);
    if (job?.state === "running" && this.stubborn) return void this.outbox.push({ ...job, code: "JOB_STOP_UNCONFIRMED" });
    if (job?.state === "running") this.jobs.set(id, { ...job, state: "stopped", exitCode: 143, endedAt: START_SEC + 600, stdout: this.printed });
    this.say(id);
  }

  private say(id: string): void {
    this.outbox.push(this.jobs.get(id) ?? this.state(id, {}));
  }

  /** The job ends by itself. Said only when somebody listens. */
  end(id: string, fields: Partial<AgentJobState> = {}, told = true): void {
    this.jobs.set(id, this.state(id, { ...this.jobs.get(id), state: "exited", exitCode: 0, endedAt: START_SEC + 600, stdout: STREAM, ...fields }));
    if (told) this.say(id);
  }

  get running(): number {
    return [...this.jobs.values()].filter((job) => job.state === "running").length;
  }
}

export interface RunHarness extends EngineHarness {
  host: FakeHost;
  /** The organization's automation switch, and how often the open pages were told to look again. */
  fleet: { paused: boolean; told: number };
  /** Everything the host has said reaches the server, and the server does what follows. */
  hear(): Promise<void>;
  back(): Promise<void>;
  later(ms: number): Promise<void>;
  jobId(): string;
}

/**
 * Harnesses that are closed after each test; call once in a spec file's body. `database` opens one for each harness, which closes it;
 * without it each has its own SQLite file.
 */
export function runHarnesses(database?: () => Promise<DataSource>): (view?: () => Partial<HostView>) => Promise<RunHarness> {
  const open: EngineHarness[] = [];
  afterEach(async () => {
    for (const one of open.splice(0)) await one.close();
    await cleanEngineRuns();
  });
  afterAll(dropSchema);
  return async (view) => {
    const host = new FakeHost();
    const fleet = { paused: false, told: 0 };
    const h = await engineHarness({ jobs: host.port, fleetPaused: () => fleet.paused, onChange: () => { fleet.told += 1; }, moving: true, ...(view ? { view } : {}), ...(database ? { db: await database() } : {}) });
    open.push(h);
    host.now = () => h.clock.now;
    const hear = async (): Promise<void> => {
      await h.drain();
      while (host.outbox.length > 0) {
        for (const state of host.outbox.splice(0)) await h.engine.agentRuns.take(HOST, state);
        await h.drain();
      }
    };
    return Object.assign(h, {
      host, hear, fleet,
      back: async () => { host.comeBack(); await h.engine.agentRuns.ready(HOST); await hear(); },
      later: async (ms: number) => { h.clock.now += ms; await h.engine.sweep(); await hear(); },
      jobId: () => { const id = host.starts[0]?.jobId; if (!id) throw new Error("No job was started"); return id; },
    });
  };
}

export const runFlow = (config: Json = {}, node: Json = {}, extra: Json = {}): Json =>
  engineFlow([{ id: "work", type: "agent.run", config: { hostId: HOST, prompt: "Fix it: s3cret", timeLimitMinutes: 60, ...config }, ...node }], [["start", "work"]], extra);

/**
 * From here on the database refuses this write, so what asks for it comes no further, as a server that stops there. Returns what
 * ends that. ⚠ IN THE DATABASE, not in a function of the server: it holds whatever the server calls to write.
 */
export async function refusing(h: EngineHarness, write: "DELETE ON automation_slots" | "UPDATE ON workflow_steps"): Promise<() => Promise<void>> {
  await h.versions().query(`CREATE TRIGGER stopped BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'the server went away'); END`);
  return async () => { await h.versions().query("DROP TRIGGER stopped"); };
}
