import { randomUUID } from "node:crypto";
import type { AgentUsage } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import type { HostView } from "../hosts/host-view";
import type { HostSession } from "../terminal/session-renames";
import { engineRun, flow, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import type { EngineDependencies } from "./workflow-engine";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** Several hosts with sessions, for specs about which one a `session.pick` takes and what it says of the others. */

export const MINUTE = 60_000;

/** The id of the `n`th host, for a fleet whose hosts a step's settings name: those are held to the form of a real one. */
export const hostId = (n: number): string => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;

export interface Reported { ago?: number; account?: string; provider?: string; resets?: Record<string, number>; behind?: number }

/** What a host reports of one AI CLI, its limits by name: measured `ago` ms before `now`, on a clock `behind` ms behind the server's. */
export function reported(now: number, left: Record<string, number | null>, { ago = 0, account, provider = "claude", resets = {}, behind = 0 }: Reported = {}): AgentUsage {
  return {
    provider, processes: 1, ts: Math.floor((now - ago - behind) / 1000), ...(account ? { account } : {}),
    windows: Object.entries(left).map(([key, remainingPct]) => ({ key, remainingPct, usedPct: remainingPct === null ? null : 100 - remainingPct, resetsAt: Math.floor((now + (resets[key] ?? 60 * MINUTE)) / 1000) })),
  };
}

export interface Fleet {
  f: EngineRun;
  /** Saves a workflow that picks one session and ends, which gives the session back. */
  workflow(config?: Json): Promise<string>;
  /** Starts it a minute later than the last, runs it as far as it goes, and gives its run's id. */
  start(workflowId: string, options?: { dryRun?: boolean }): Promise<string>;
  /** The same, and says what it took: `h1/w1`, or its pick's state when it took none. */
  go(workflowId: string, options?: { dryRun?: boolean }): Promise<string>;
  /** The pick of a run as it is written down now. */
  pick(runId: string): Promise<WorkflowStep>;
  /** The hosts as a step reads them. */
  list(): Promise<HostView[]>;
  /** The host reports, which wakes every waiting pick, and the picks look again. */
  beat(hostId: string): Promise<void>;
  /** Writes down an ended run whose pick took `hostId` at `at`. */
  took(workflowId: string, hostId: string, at: number, step?: Partial<WorkflowStep>): Promise<void>;
  /** Sessions somebody else holds, as `h1/w1`: a lease on one is refused, and no view says so yet. */
  refused: Set<string>;
  /** What a refused lease says instead of that somebody holds the session, by session. */
  codes: Map<string, string>;
  /** Sessions that are no longer free by the time the step holds them. */
  busy: Set<string>;
  /** Called while a step looks again at the session it holds, once. */
  during: { look: (() => Promise<void>) | null };
  views: Record<string, Partial<HostView>>;
  /** What is different about a session, by `h1/w1`. */
  sessions: Record<string, Partial<HostSession>>;
}

/** Hosts in the order of the host list, each with empty shells somebody switched automated input on for. `extra`: what else is different about the server. */
export async function fleet(hosts: Record<string, string[]>, extra: Partial<EngineDependencies> = {}): Promise<Fleet> {
  const held = new Map<string, string>();
  const refused = new Set<string>();
  const codes = new Map<string, string>();
  const busy = new Set<string>();
  const during: Fleet["during"] = { look: null };
  const views: Fleet["views"] = {};
  const sessions: Fleet["sessions"] = {};
  const view = (id: string, looking = false): HostView => ({
    id, label: id, online: true, enabled: true, tags: [], ...views[id],
    sessions: hosts[id]!.map((name): HostSession => ({
      name, backend: "tmux", tmuxId: `$${name.slice(1)}`, attached: 0, windows: 1,
      activity: { state: looking && busy.has(`${id}/${name}`) ? "busy" : "shell", source: "process" },
      automation: {
        enabled: true, enabledFrom: "session", wakeOnNotes: true, wakeOnNotesFrom: "organization", pending: null,
        lease: [...held.values()].includes(`${id}/${name}`) ? { leaseId: "x", expiresAt: "", intervenedAt: null, intervenedBy: null } : null,
      },
      ...sessions[`${id}/${name}`],
    })),
  }) as unknown as HostView;
  const f = await engineRun({
    hosts: {
      list: async () => Object.keys(hosts).map((id) => view(id)),
      getView: async (_organizationId: string, id: string) => {
        const look = during.look;
        during.look = null;
        await look?.();
        return view(id, true);
      },
      getById: async () => ({ organizationId: ORG }),
      heartbeatReceivedAt: () => null,
    } as unknown as EngineDependencies["hosts"],
    dispatch: {
      lease: async (_organizationId: string, hostId: string, target: { sessionKey: string }) => {
        const name = `${hostId}/w${target.sessionKey.slice(1)}`;
        if (refused.has(name) || [...held.values()].includes(name)) throw new AppException(codes.get(name) ?? "SESSION_LEASED", "Another workflow or tool holds this session", 409);
        const leaseId = randomUUID();
        held.set(leaseId, name);
        return { leaseId, expiresAt: new Date(Date.now() + MINUTE).toISOString() };
      },
      releaseLease: async (_organizationId: string, leaseId: string) => ({ released: held.delete(leaseId) }),
      leasesOfRun: async () => [],
      renewLease: async () => undefined,
      setRunTags: async () => false,
    } as unknown as EngineDependencies["dispatch"],
    ...extra,
  });
  const start: Fleet["start"] = async (workflowId, options = {}) => {
    f.clock.now += MINUTE;
    const { id } = await f.service.runManual(ORG, workflowId, OWNER, {}, options);
    await f.settle();
    return id;
  };
  const pick: Fleet["pick"] = (runId) => f.db.getRepository(WorkflowStep).findOneByOrFail({ runId, nodeId: "pick" });
  const go: Fleet["go"] = async (workflowId, options) => {
    const { status, output } = await pick(await start(workflowId, options));
    return status === "succeeded" ? `${String(output?.hostId)}/${String(output?.sessionName)}` : status;
  };
  return {
    f, refused, codes, busy, during, views, sessions, start, go, pick,
    list: async () => Object.keys(hosts).map((id) => view(id)),
    async beat(hostId) {
      await f.engine.noteHostEvent({ type: "host.heartbeat", hostId });
      await f.settle();
    },
    async workflow(config = { order: "leastRecent" }) {
      return (await f.service.create(ORG, OWNER, flow([{ id: "pick", type: "session.pick", config: { want: "shell", ...config } }], [["start", "pick"]]))).id;
    },
    async took(workflowId, hostId, at, step = {}) {
      const [runs, steps] = [f.db.getRepository(WorkflowRun), f.db.getRepository(WorkflowStep)];
      // Copied from a dry run, whose own pick counts for nothing.
      const dry = { workflowId, dryRun: true };
      if (!(await runs.existsBy(dry))) await go(workflowId, { dryRun: true });
      const ended = await runs.findOneByOrFail(dry);
      const pick = await steps.findOneByOrFail({ runId: ended.id, nodeId: "pick" });
      const runId = randomUUID();
      await runs.insert({ ...ended, id: runId, dryRun: false } as never);
      await steps.insert({ ...pick, id: randomUUID(), runId, output: { hostId }, finishedAt: new Date(at), ...step } as never);
    },
  };
}
