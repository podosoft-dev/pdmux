import type { AgentDownstream, AgentTerminalAbility, MuxActivity, MuxSession } from "@pdmux/protocol";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { SessionAutomationChoice } from "../automation/session-automation-choice.entity";
import { SessionAutomation } from "../automation/session-automation.entity";
import { SessionDispatch } from "../automation/session-dispatch.entity";
import { SessionDispatchService, type DispatchTarget, type DispatchTransport, type LeaseIntervention } from "../automation/session-dispatch.service";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import { clockBehind, viewClock } from "../hosts/host-clock";
import { Host } from "../hosts/host.entity";
import type { HostView } from "../hosts/host-view";
import { engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import type { EngineDependencies } from "./workflow-engine";
import type { WorkflowRun } from "./workflow.entity";

/**
 * The real engine over the REAL dispatch service and its leases, on one SQLite file: what a person's typing does to a
 * session a run holds is decided by `noteHeartbeat`, the lease and the gate, so nothing of that is stood in for here.
 * Only the host is: it reports what `beat` says, and takes every request it is sent.
 */
export const SESSION: DispatchTarget = { backend: "tmux", sessionKey: "$1" };
/** Its one session where the host is asked for a native one. */
export const NATIVE_SESSION: DispatchTarget = { backend: "native", sessionKey: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };

/** An AI CLI picked idle, prompted, waited for, and prompted again: the second prompt is what a person's typing stops. */
export function twoPrompts(nodes: Json[] = [], edges: Array<[string, string, string?]> = [], extra: Json = {}): Json {
  return flow(
    [
      { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "first", type: "agent.prompt", config: { text: "Fix the test" } },
      { id: "turn", type: "agent.wait" },
      { id: "second", type: "agent.prompt", config: { text: "Now commit it" } },
      ...nodes,
    ],
    [["start", "pick"], ["pick", "first"], ["first", "turn"], ["turn", "second"], ...edges],
    { name: "Fix", ...extra },
  );
}

/** One dispatch frame's request, as the host receives it. */
export interface SentDispatch {
  commandId: string;
  action: string;
  text: string;
  permissionMode?: string;
  sessionCreatedAt?: number;
}

/**
 * When the host's sessions were created, in epoch seconds. `reported`: what the host says, null for an agent that does not.
 * `made`: what the agent finds when it is about to type; null for one that does not look.
 */
export interface TmuxMade {
  reported: number | null;
  made: number | null;
}

export interface HeldSession extends EngineRun {
  dispatches: SessionDispatchService;
  /** The prompts the host was sent, in order. */
  prompts(): string[];
  /** What the host did of it: each text it typed or action it took, with when tmux made the session that got it. */
  typed(): { text: string; into: number | null }[];
  tmux: TmuxMade;
  /** Each stop the dispatch service told of. */
  stops: LeaseIntervention[];
  /** The texts whose prompt the host refuses: it answers that nothing was submitted. */
  refuses: string[];
  /**
   * Reading the host fails while `view` is set, as when the database does not answer. `sending` fails the dispatch
   * service's own read while a request holds its slots: the read just before a send, and not the gate's before it.
   */
  broken: { view: boolean; sending: boolean };
  /** The version the host's agent reports, to the engine's view and to the dispatch service alike. */
  agent: { version: string | null };
  /** Every request the host was sent, as the agent receives it. */
  sent(): readonly SentDispatch[];
  /** The host reports the session as `activity`; every step that waits on it looks again. */
  beat(activity: Partial<MuxActivity>): Promise<void>;
  /** The CLI is working since a second from now, then idle again a second later, with `activity` on top. */
  turnEnds(activity?: Partial<MuxActivity>): Promise<void>;
  /** The host's clock in whole seconds, as an agent writes times. */
  seconds(): number;
  /**
   * Whether the host's agent is connected, and how busy the host says it is. While `silent`, it answers no request by
   * itself: `answer` is what it says to the oldest one it has not answered.
   */
  host: { online: boolean; cpuPct: number; silent: boolean };
  answer(code?: string): Promise<void>;
  /** The organization's automation switch, as the engine and the dispatch service both read it. */
  fleet: { paused: boolean };
  /**
   * What happens once: just before the engine's next request is recorded, just after it read one, while one is taken from
   * the queue, or before the engine is told how one ended.
   */
  meanwhile: Record<"submit" | "read" | "taken" | "told", (() => Promise<unknown>) | null>;
  settleAll(): Promise<void>;
}

const made: HeldSession[] = [];

/** Stops every dispatch service made since the last call; `cleanEngineRuns` closes the databases after it. */
export function stopHeldSessions(): void {
  for (const one of made.splice(0)) one.dispatches.stop();
}

/**
 * `shells`: the host has this many plain shells (`$1`, `$2`) in place of its one idle CLI. `hostBehindMs`: how far the host's
 * clock is behind the server's; every time the host reports is by it. `tmux`: when tmux made its sessions; without it the
 * host's agent is an older one, which does not say it. `native`: its one session is pdmux's own (`NATIVE_SESSION`).
 * `transport`: whether its agent is connected and what it can do, in place of `host.online` and an agent that takes input.
 */
export async function heldSession(extra: Partial<EngineDependencies> = {}, { hostBehindMs = 0, ...options }: { shells?: number; hostBehindMs?: number; tmux?: TmuxMade; native?: boolean; transport?: Pick<DispatchTransport, "isConnected" | "isReady" | "terminalAbility"> } = {}): Promise<HeldSession> {
  const at = Date.parse("2026-12-16T00:00:00Z") / 1000;
  const hostSec = (serverMs: number): number => Math.floor((serverMs - hostBehindMs) / 1000);
  let activity = (options.shells ? { state: "shell", source: "process" } : { state: "idle", source: "hook", profile: "claude", since: hostSec(at * 1000) - 60 }) as MuxActivity;
  let beatAt = at * 1000;
  /** As the server makes it of each report (`HostView.clockBehindMs`). */
  const behind = (): { clockBehindMs: number } => ({ clockBehindMs: clockBehind(hostSec(beatAt), beatAt) });
  let dispatches: SessionDispatchService | null = null;
  const real = (): SessionDispatchService => {
    if (!dispatches) throw new Error("The dispatch service is made after the database");
    return dispatches;
  };
  const tmux: TmuxMade = options.tmux ?? { reported: null, made: null };
  const sessions = (): MuxSession[] => Array.from({ length: options.shells ?? 1 }, (_, index) => ({
    name: `w${index + 1}`, ...(options.native ? { backend: "native" as const, sessionId: NATIVE_SESSION.sessionKey } : { backend: "tmux" as const, tmuxId: `$${index + 1}` }), attached: 1, windows: 1, activity, ...(tmux.reported === null ? {} : { createdAt: tmux.reported }),
  }));
  const host = { online: true, cpuPct: 5, silent: false };
  const fleet = { paused: false };
  const settings = { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: fleet.paused }) };
  const meanwhile: HeldSession["meanwhile"] = { submit: null, read: null, taken: null, told: null };
  const happens = async (when: keyof HeldSession["meanwhile"]): Promise<void> => {
    const next = meanwhile[when];
    meanwhile[when] = null;
    await next?.();
  };
  let taking = false;
  const broken = { view: false, sending: false };
  const agent: { version: string | null } = { version: "0.1.50" };
  const view = async (): Promise<HostView> => {
    if (broken.view) throw new Error("The host could not be read");
    const [decorated] = await real().decorate(ORG, [{
      id: HOST, label: "build-1", online: host.online, enabled: true, tags: ["build"], agentVersion: agent.version, capabilities: ["files", "files-transfer-v1"],
      resource: { cpuPct: host.cpuPct, memPct: 20, load1: 0.1 }, sessions: sessions(), ...behind(),
    } as unknown as HostView]);
    return decorated!;
  };
  const dispatchJobs: Array<{ payload: unknown; dueAt: number }> = [];
  const frames: SentDispatch[] = [];
  const base = await engineRun({
    dispatch: new Proxy({}, {
      get: (_target, name) => async (...args: unknown[]) => {
        if (name === "submit") await happens("submit");
        const answer = await (real() as unknown as Record<string | symbol, (...args: unknown[]) => unknown>)[name]?.call(real(), ...args);
        if (name === "get") await happens("read");
        return answer;
      },
    }) as EngineDependencies["dispatch"],
    settings,
    hosts: { list: async () => [await view()], getView: () => view(), getById: async () => ({ organizationId: ORG }), heartbeatReceivedAt: () => beatAt } as unknown as EngineDependencies["hosts"],
    ...extra,
  });
  const now = (): number => base.clock.now;
  await base.db.getRepository(Host).insert({ id: HOST, organizationId: ORG, label: "build-1" });
  dispatches = new SessionDispatchService(
    { dispatches: base.db.getRepository(SessionDispatch), choices: base.db.getRepository(SessionAutomationChoice), automations: base.db.getRepository(SessionAutomation) },
    new AutomationSlots(base.db, base.db.getRepository(AutomationSlot), now),
    {
      get: async (_organizationId, id) => {
        if (taking) await happens("taken");
        if (broken.sending && (await base.db.getRepository(AutomationSlot).count({ where: { kind: "dispatch" } })) > 0) throw new Error("The host could not be read");
        return { id, organizationId: ORG, enabled: true, agentVersion: agent.version, lastHeartbeat: { ts: hostSec(beatAt), sessions: sessions() } } as Host;
      },
    },
    settings,
    {
      isConnected: (hostId) => options.transport?.isConnected(hostId) ?? host.online,
      isReady: (hostId) => options.transport?.isReady(hostId) ?? host.online,
      terminalAbility: (hostId) => options.transport?.terminalAbility(hostId) ?? ({ nativeSessions: true, screenProtocol: 1, dispatch: true }) as AgentTerminalAbility,
      sendToHost: (_hostId: string, frame: AgentDownstream) => {
        frames.push((frame as unknown as { dispatch: (typeof frames)[number] }).dispatch);
        return true;
      },
    },
    { enqueue: async (_name, payload, queued) => { dispatchJobs.push({ payload, dueAt: now() + (queued?.delayMs ?? 0) }); } },
    async () => true,
    now,
  );
  const stops: LeaseIntervention[] = [];
  dispatches.onIntervened((event) => stops.push(event));
  dispatches.onOutcome((row) => void happens("told").then(() => base.engine.noteDispatch(row)));
  dispatches.setRunLook((row) => base.engine.pauseHold(row));
  dispatches.onLeaseTime((told) => base.engine.noteLeaseTime(told));
  for (const { tmuxId } of sessions()) await dispatches.setEnabled(ORG, HOST, options.native ? NATIVE_SESSION : { backend: "tmux", sessionKey: String(tmuxId) }, true, { id: "owner", name: "Owner", by: "person" });

  let answered = 0;
  const refuses: string[] = [];
  const typed: ReturnType<HeldSession["typed"]> = [];
  const answerNext = async (said?: string): Promise<void> => {
    const frame = frames[answered++];
    if (!frame) throw new Error("The host has nothing to answer");
    // As the agent does: it types only into the session it was asked for, and an older one does not look.
    const another = tmux.made !== null && frame.sessionCreatedAt !== undefined && frame.sessionCreatedAt !== tmux.made;
    const code = said ?? (another ? "SESSION_MAY_BE_ANOTHER" : frame.action === "send" && refuses.includes(frame.text) ? "SEND_INPUT_CHANGED" : "ok");
    if (code === "ok") typed.push({ text: frame.action === "send" ? frame.text : frame.action, into: tmux.made });
    await real().settle(HOST, { commandId: frame.commandId, code, message: "", lines: [] });
  };
  const settleAll = async (): Promise<void> => {
    for (let quiet = 0; quiet < 3; quiet++) {
      await base.settle();
      for (const job of dispatchJobs.filter((one) => one.dueAt <= now())) {
        quiet = 0;
        dispatchJobs.splice(dispatchJobs.indexOf(job), 1);
        taking = true;
        await real().run(job.payload).finally(() => { taking = false; });
      }
      while (!host.silent && answered < frames.length) {
        quiet = 0;
        await answerNext();
      }
      // `noteDispatch` wakes the step off the call that closed the request.
      await Bun.sleep(1);
    }
  };
  const held: HeldSession = {
    ...base,
    get held() { return base.held; },
    set held(value) { base.held = value; },
    dispatches,
    stops,
    refuses,
    broken,
    agent,
    host,
    fleet,
    meanwhile,
    async answer(code) {
      await answerNext(code);
      await settleAll();
    },
    sent: () => frames,
    typed: () => typed,
    tmux,
    prompts: () => frames.flatMap((frame) => (frame.action === "send" ? [frame.text] : [])),
    seconds: () => hostSec(now()),
    settleAll,
    async beat(next) {
      activity = { ...activity, ...next } as MuxActivity;
      beatAt = now();
      // ⚠ IN THE ORDER OF A REAL REPORT (`agent-ingest.service.ts`): the runs that wait are woken before the leases are checked, and
      // nothing holds them until that is done. So what a run takes by this report is there when the check comes.
      await base.engine.noteHostEvent({ type: "host.heartbeat", hostId: HOST });
      await settleAll();
      await real().noteHeartbeat(HOST, sessions(), viewClock(behind()));
      await settleAll();
    },
    async turnEnds(next = {}) {
      base.clock.now += 1_000;
      await held.beat({ state: "busy", since: held.seconds() });
      base.clock.now += 2_000;
      await held.beat({ state: "idle", since: held.seconds(), ...next });
    },
    async start(raw, inputs = {}, options = {}): Promise<WorkflowRun> {
      const run = await base.start(raw, inputs, options);
      await settleAll();
      return base.run(run.id);
    },
  };
  made.push(held);
  return held;
}
