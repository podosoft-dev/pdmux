import { randomUUID } from "node:crypto";
import { SESSION_NAME_PATTERN } from "@pdmux/protocol/terminal";
import type { AgentDownstream, AgentTerminalAbility, MuxSession } from "@pdmux/protocol";
import type { DataSource } from "typeorm";

import type { AuditEntry } from "../audit/audit-events";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { readOpenedResource } from "../automation/opened-session";
import { SessionAutomationChoice } from "../automation/session-automation-choice.entity";
import { SessionAutomation } from "../automation/session-automation.entity";
import { SessionDispatch } from "../automation/session-dispatch.entity";
import { SessionDispatchService, type DispatchVia } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { Host } from "../hosts/host.entity";
import type { HostView } from "../hosts/host-view";
import { engineRun, flow, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { hostId, MINUTE } from "./pick-fleet.fixture";
import type { RunSessions, SessionOwner } from "./session-open";
import type { EngineDependencies } from "./workflow-engine";
import type { WorkflowRun, WorkflowStep } from "./workflow.entity";

/**
 * Hosts whose agents open and end native sessions, over the real leases. The stand-in keeps to what the agent does
 * (`agent/internal/session/engine.go`): a name of 1 to 32 letters, digits, `-` and `_`; `SESSION_EXISTS` for one that is there;
 * 16 sessions at most; and ending one that is gone is no error, and one that is there stops two seconds later (`term/pty.go`). ⚠ THE SERVER SEES A SESSION ONLY WITH THE HOST'S NEXT REPORT
 * (`beat`), and sees it as it was then.
 */

interface Live { id: string; name: string; createdAt: number; attached: number; state: string; profile?: string; ended?: string; since?: number; typedAt?: number; answeredAt?: number; lastOutputAt?: number | undefined; goneAt?: number }

/** The sessions of a host that nobody ended. */
export const alive = (host: FakeHost): Live[] => host.live.filter(({ goneAt }) => goneAt === undefined);

export interface FakeHost {
  id: string;
  live: Live[];
  online: boolean;
  tags: string[];
  /** The host makes no report when it is asked for one. */
  silent: boolean;
  /** Asked for a report, it never answers, as to a server that stops meanwhile. */
  stuck: boolean;
  /** What a session it opens is in. */
  opensIn: string;
  /** `lost`: it opens the session and the answer never comes in time. `never`: nothing comes at all, as to a server that stopped. `unsent`: the same, and nothing was opened. Else a refusal's code. */
  opens: "ok" | "lost" | "never" | "unsent" | (string & {});
  /** What ending a session is refused with. */
  endsWith: string | null;
  ability: Partial<AgentTerminalAbility>;
  load1: number;
  /** What its reports say of the usage of its accounts (`HostView.usage`). */
  usage?: HostView["usage"];
  /**
   * What its reports say of the native sessions (`agent.go`): `whole`, all of them. `silent`, the session engine did not answer, so none
   * is named and nothing says why. `partial`, one of its engines did not: only `w…` is named, and `nativeListed` is false. `old`, an agent
   * that names them and never says whether the list is whole.
   */
  list: "whole" | "silent" | "partial" | "old";
  /** Called as the host is asked for a report, before it makes it. */
  onReport: (() => void) | null;
}

export interface OpenFleet {
  f: EngineRun;
  dispatches: SessionDispatchService;
  hosts: FakeHost[];
  /** Every request to open and to end a session, as `h1 flow-…`, whether or not it was done. */
  asked: string[];
  ended: string[];
  owners: SessionOwner[];
  audits: AuditEntry[];
  settings: { automatedInputDefault: boolean; automationPaused: boolean };
  add(id: string, extra?: Partial<FakeHost>): FakeHost;
  /** The host reports, `ms` later than the last thing that happened. */
  beat(host: FakeHost, ms?: number): Promise<void>;
  /** The host as the server has it from its last report. */
  view(host: FakeHost): Promise<HostView>;
  settle(): Promise<void>;
  sweep(): Promise<void>;
  save(config?: Json, after?: { nodes: Json[]; edges: Array<[string, string, string?]> }): Promise<string>;
  start(workflowId: string, options?: { dryRun?: boolean }): Promise<string>;
  pick(runId: string): Promise<WorkflowStep>;
  run(runId: string): Promise<WorkflowRun>;
  /** The answer of the approval that keeps a run waiting. */
  answer(runId: string, option?: string): Promise<void>;
  /** Writes the host down, which a prompt sent to it refers to. */
  known(host: FakeHost): Promise<void>;
  /** Somebody has pdmux send a prompt to a session, and the agent does. Its id. */
  send(host: FakeHost, sessionKey: string, via: DispatchVia): Promise<string>;
  /** The rows that remember sessions for their end, but for those that their host is stopping by now. */
  remembered(): Promise<number>;
}

const made: SessionDispatchService[] = [];
export function stopOpenFleets(): void {
  for (const one of made.splice(0)) one.stop();
}

export const live = (name: string, extra: Partial<Live> = {}): Live => ({ id: randomUUID(), name, createdAt: 1_000, attached: 0, state: "shell", lastOutputAt: 1_000, ...extra });

/** `extra`: what else is different about the server. `db`: a database other than the default one. */
export async function openFleet(extra: Partial<EngineDependencies> = {}, db?: DataSource): Promise<OpenFleet> {
  const hosts: FakeHost[] = [];
  const reports = new Map<string, { at: number; sessions: MuxSession[]; nativeListed?: boolean }>();
  const asked: string[] = [];
  const ended: string[] = [];
  const owners: SessionOwner[] = [];
  const audits: AuditEntry[] = [];
  const settings = { automatedInputDefault: true, automationPaused: false };
  const fleetSettings = { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, ...settings }) };
  const byId = (id: string): FakeHost => {
    const host = hosts.find((one) => one.id === id);
    if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    return host;
  };
  let dispatches: SessionDispatchService | null = null;
  const seconds = (ms: number): number => Math.floor(ms / 1000);
  const ability = (host: FakeHost): AgentTerminalAbility => ({ nativeSessions: true, screenProtocol: 1, dispatch: true, startClearsLine: true, ...host.ability }) as AgentTerminalAbility;
  const views = async (some: FakeHost[]): Promise<HostView[]> => dispatches!.decorate(ORG, some.map((host) => ({
    id: host.id, label: `host-${host.id.slice(-1)}`, online: host.online, enabled: true, tags: host.tags, agentVersion: "0.1.60", capabilities: [], terminal: ability(host),
    resource: { cpuPct: 5, memPct: 20, load1: host.load1 }, reportedAt: reports.has(host.id) ? seconds(reports.get(host.id)!.at) : null, clockBehindMs: 0, ...(host.usage ? { usage: host.usage } : {}), sessions: structuredClone(reports.get(host.id)?.sessions ?? []),
  }) as unknown as HostView));

  const beat = async (host: FakeHost, ms = 5_000): Promise<void> => {
    f.clock.now += ms;
    host.live = host.live.filter(({ goneAt }) => goneAt === undefined || goneAt > f.clock.now);
    const named = host.list === "silent" ? [] : host.list === "partial" ? host.live.filter(({ name }) => name.startsWith("w")) : host.live;
    const sessions = named.map((one): MuxSession => ({
      name: one.name, backend: "native", sessionId: one.id, attached: one.attached, windows: 1, createdAt: one.createdAt,
      activity: { state: one.state, source: "process", since: one.since ?? one.createdAt, ...(one.lastOutputAt === undefined ? {} : { lastOutputAt: one.lastOutputAt }), ...(one.profile ? { profile: one.profile } : {}), ...(one.ended ? { ended: one.ended } : {}), ...(one.typedAt === undefined ? {} : { humanInputAt: one.typedAt }), ...(one.answeredAt === undefined ? {} : { humanAnswerAt: one.answeredAt }) },
    }));
    reports.set(host.id, { at: f.clock.now, sessions, ...(host.list === "whole" || host.list === "partial" ? { nativeListed: host.list === "whole" } : {}) });
    await dispatches!.noteHeartbeat(host.id, sessions);
    await f.engine.noteHostEvent({ type: "host.heartbeat", hostId: host.id });
  };
  const lastHeartbeat = (id: string) => {
    const { at, ...said } = reports.get(id) ?? { at: 0, sessions: [] };
    return { ts: seconds(at), ...structuredClone(said) };
  };
  const sessions: RunSessions = {
    open: async (owner, id, name) => {
      const host = byId(id);
      asked.push(`${id.slice(-1)} ${name}`);
      owners.push(owner);
      if (!host.online) throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
      if (host.opens === "unsent") return new Promise(() => undefined);
      if (!["ok", "lost", "never"].includes(host.opens)) throw new AppException(host.opens, "refused", 409);
      if (!SESSION_NAME_PATTERN.test(name)) throw new AppException("INVALID_SESSION_NAME", "refused", 400);
      if (host.live.some((one) => one.name === name)) throw new AppException("SESSION_EXISTS", "refused", 409);
      if (host.live.length >= 16) throw new AppException("SESSION_LIMIT", "refused", 409);
      const opened = live(name, { state: host.opensIn, createdAt: seconds(f.clock.now), lastOutputAt: seconds(f.clock.now) });
      host.live.push(opened);
      if (host.opens === "never") return new Promise(() => undefined);
      if (host.opens === "lost") throw new AppException("TERMINAL_TIMEOUT", "The host's agent did not answer in time", 504);
      return { sessionId: opened.id };
    },
    end: async (_owner, id, sessionId) => {
      const host = byId(id);
      ended.push(host.live.find((one) => one.id === sessionId)?.name ?? sessionId);
      if (host.endsWith) throw new AppException(host.endsWith, "refused", host.endsWith === "FORBIDDEN" ? 403 : 504);
      for (const one of host.live) if (one.id === sessionId) one.goneAt = f.clock.now + 2_000;
    },
    report: async (id) => {
      const host = byId(id);
      if (host.stuck) return new Promise(() => undefined);
      if (!host.online || host.silent) return false;
      host.onReport?.();
      await beat(host, 1_000);
      return true;
    },
  };
  const f = await engineRun({
    dispatch: new Proxy({}, { get: (_target, name) => (...args: unknown[]) => (dispatches as unknown as Record<string | symbol, (...args: unknown[]) => unknown>)[name]?.(...args) }) as EngineDependencies["dispatch"],
    settings: fleetSettings as EngineDependencies["settings"],
    hosts: { list: () => views(hosts), getView: async (_organizationId: string, id: string) => (await views([byId(id)]))[0]!, getById: async (id: string) => (hosts.some((one) => one.id === id) ? { organizationId: ORG, lastHeartbeat: lastHeartbeat(id) } : null), heartbeatReceivedAt: (id: string) => reports.get(id)?.at ?? null } as unknown as EngineDependencies["hosts"],
    audit: (entry) => { audits.push(entry); },
    sessions,
    ...extra,
  }, db);
  const repository = <T extends object>(entity: new () => T) => f.db.getRepository(entity);
  dispatches = new SessionDispatchService(
    { dispatches: repository(SessionDispatch), choices: repository(SessionAutomationChoice), automations: repository(SessionAutomation) },
    new AutomationSlots(f.db, repository(AutomationSlot), () => f.clock.now),
    { get: async (_organizationId, id) => ({ id, organizationId: ORG, enabled: true, agentVersion: "0.1.60", lastHeartbeat: lastHeartbeat(id) }) as unknown as Host },
    fleetSettings as never,
    { isConnected: (id) => byId(id).online, isReady: (id) => byId(id).online, terminalAbility: (id) => ability(byId(id)), sendToHost: (_id: string, _frame: AgentDownstream) => true },
    { enqueue: async () => undefined },
    async () => true,
    () => f.clock.now,
  );
  // Bound, as the engine calls them off the object.
  for (const name of ["lease", "releaseLease", "renewLease", "leasesOfRun", "personAnsweredSince", "inputSince", "setRunTags", "submit", "get"] as const) (dispatches as unknown as Record<string, unknown>)[name] = (dispatches[name] as (...args: never[]) => unknown).bind(dispatches);
  made.push(dispatches);

  /** What a host answers comes off the job that asked. */
  const settle = async (): Promise<void> => {
    for (let quiet = 0; quiet < 4; quiet++) {
      await f.settle();
      await Bun.sleep(1);
    }
  };
  const known: OpenFleet["known"] = async ({ id }) => {
    if (!(await repository(Host).findOneBy({ id }))) await repository(Host).insert({ id, organizationId: ORG, label: id.slice(-1) });
  };
  const pick: OpenFleet["pick"] = async (runId) => (await f.steps(runId)).get("pick")!;
  return {
    f, dispatches, hosts, asked, ended, owners, audits, settings, settle, pick, known,
    add(id, extra = {}) {
      const host: FakeHost = { id, live: [], online: true, tags: [], silent: false, stuck: false, opensIn: "shell", opens: "ok", endsWith: null, ability: {}, load1: 0.1, list: "whole", onReport: null, ...extra };
      hosts.push(host);
      return host;
    },
    async beat(host, ms) {
      await beat(host, ms);
      await settle();
    },
    view: async (host) => (await views([host]))[0]!,
    async sweep() {
      f.clock.now += MINUTE;
      await f.sweep();
      await settle();
    },
    async save(config = {}, after = { nodes: [{ id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } }], edges: [["pick", "ask"]] }) {
      const node = { id: "pick", type: "session.pick", config: { want: "shell", open: true, maxPerHost: 2, ...config } };
      return (await f.service.create(ORG, OWNER, flow([node, ...after.nodes], [["start", "pick"], ...after.edges]))).id;
    },
    async start(workflowId, options = {}) {
      f.clock.now += 1_000;
      const { id } = await f.service.runManual(ORG, workflowId, OWNER, {}, options);
      await settle();
      return id;
    },
    run: (runId) => f.run(runId),
    async answer(runId, option = "ok") {
      f.clock.now += 1_000;
      await f.engine.decide((await f.steps(runId)).get("ask")!, option, { id: "owner", name: "Owner" });
      await settle();
    },
    async send(host, sessionKey, via) {
      f.clock.now += 1_000;
      await known(host);
      const row = await dispatches!.submit({ organizationId: ORG, hostId: host.id, target: { backend: "native", sessionKey }, action: "send", request: { text: "hello", submit: true }, caller: { id: "owner", name: "Owner", via } });
      await dispatches!.run({ id: row.id });
      await dispatches!.settle(host.id, { commandId: row.id, code: "ok", message: "", lines: [] });
      if ((await repository(SessionDispatch).findOneByOrFail({ id: row.id })).status !== "done") throw new Error("The prompt was not sent");
      return row.id;
    },
    async remembered() {
      const ending = new Set(hosts.flatMap(({ live }) => live.filter(({ goneAt }) => goneAt !== undefined).map(({ name }) => name)));
      return (await repository(AutomationSlot).find()).filter(({ resource }) => ending.has(readOpenedResource(resource)?.name ?? "") === false && resource.startsWith("opened:")).length;
    },
  };
}

export { hostId, MINUTE };
