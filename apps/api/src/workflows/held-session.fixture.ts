import type { AgentDownstream, AgentTerminalAbility, MuxActivity, MuxSession } from "@pdmux/protocol";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { SessionAutomation } from "../automation/session-automation.entity";
import { SessionDispatch } from "../automation/session-dispatch.entity";
import { SessionDispatchService, type DispatchTarget, type LeaseIntervention } from "../automation/session-dispatch.service";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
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

export interface HeldSession extends EngineRun {
  dispatches: SessionDispatchService;
  /** The prompts the host was sent, in order. */
  prompts(): string[];
  /** Each stop the dispatch service told of. */
  stops: LeaseIntervention[];
  /** The texts whose prompt the host refuses: it answers that nothing was submitted. */
  refuses: string[];
  /** Reading the host fails while `view` is set, as when the database does not answer. */
  broken: { view: boolean };
  /** The host reports the session as `activity`; every step that waits on it looks again. */
  beat(activity: Partial<MuxActivity>): Promise<void>;
  /** The CLI is working since a second from now, then idle again a second later, with `activity` on top. */
  turnEnds(activity?: Partial<MuxActivity>): Promise<void>;
  /** The server's clock in whole seconds, as an agent writes times. */
  seconds(): number;
  settleAll(): Promise<void>;
}

const made: HeldSession[] = [];

/** Stops every dispatch service made since the last call; `cleanEngineRuns` closes the databases after it. */
export function stopHeldSessions(): void {
  for (const one of made.splice(0)) one.dispatches.stop();
}

export async function heldSession(extra: Partial<EngineDependencies> = {}): Promise<HeldSession> {
  const at = Date.parse("2026-12-16T00:00:00Z") / 1000;
  let activity: MuxActivity = { state: "idle", source: "hook", profile: "claude", since: at - 60 } as MuxActivity;
  let beatAt = at * 1000;
  let dispatches: SessionDispatchService | null = null;
  const real = (): SessionDispatchService => {
    if (!dispatches) throw new Error("The dispatch service is made after the database");
    return dispatches;
  };
  const session = (): MuxSession => ({ name: "w1", backend: "tmux", tmuxId: SESSION.sessionKey, attached: 1, windows: 1, activity });
  const broken = { view: false };
  const view = async (): Promise<HostView> => {
    if (broken.view) throw new Error("The host could not be read");
    const [decorated] = await real().decorate([{
      id: HOST, label: "build-1", online: true, enabled: true, tags: ["build"], agentVersion: "0.1.50", capabilities: ["files", "files-transfer-v1"],
      resource: { cpuPct: 5, memPct: 20, load1: 0.1 }, sessions: [session()],
    } as unknown as HostView]);
    return decorated!;
  };
  const dispatchJobs: unknown[] = [];
  const frames: Array<{ commandId: string; action: string; text: string }> = [];
  const base = await engineRun({
    dispatch: new Proxy({}, { get: (_target, name) => (real() as unknown as Record<string | symbol, (...args: unknown[]) => unknown>)[name]?.bind(real()) }) as EngineDependencies["dispatch"],
    hosts: { list: async () => [await view()], getView: () => view(), getById: async () => ({ organizationId: ORG }), heartbeatReceivedAt: () => beatAt } as unknown as EngineDependencies["hosts"],
    ...extra,
  });
  const now = (): number => base.clock.now;
  await base.db.getRepository(Host).insert({ id: HOST, organizationId: ORG, label: "build-1" });
  dispatches = new SessionDispatchService(
    { dispatches: base.db.getRepository(SessionDispatch), automations: base.db.getRepository(SessionAutomation) },
    new AutomationSlots(base.db, base.db.getRepository(AutomationSlot), now),
    { get: async (_organizationId, id) => ({ id, organizationId: ORG, enabled: true, agentVersion: "0.1.50" }) as Host },
    { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS }) },
    {
      isConnected: () => true,
      terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: true }) as AgentTerminalAbility,
      sendToHost: (_hostId: string, frame: AgentDownstream) => {
        frames.push((frame as unknown as { dispatch: (typeof frames)[number] }).dispatch);
        return true;
      },
    },
    { enqueue: async (_name, payload) => { dispatchJobs.push(payload); } },
    async () => true,
    now,
  );
  const stops: LeaseIntervention[] = [];
  dispatches.onIntervened((event) => stops.push(event));
  dispatches.onOutcome((row) => void base.engine.noteDispatch(row));
  await dispatches.setEnabled(ORG, HOST, SESSION, true, { id: "owner", name: "Owner", via: "web" });

  let answered = 0;
  const refuses: string[] = [];
  const settleAll = async (): Promise<void> => {
    for (let quiet = 0; quiet < 3; quiet++) {
      await base.settle();
      for (const job of dispatchJobs.splice(0)) {
        quiet = 0;
        await real().run(job);
      }
      for (; answered < frames.length; answered++) {
        quiet = 0;
        const frame = frames[answered]!;
        await real().settle(HOST, { commandId: frame.commandId, code: frame.action === "send" && refuses.includes(frame.text) ? "SEND_INPUT_CHANGED" : "ok", message: "", lines: [] });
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
    prompts: () => frames.flatMap((frame) => (frame.action === "send" ? [frame.text] : [])),
    seconds: () => Math.floor(now() / 1000),
    settleAll,
    async beat(next) {
      activity = { ...activity, ...next } as MuxActivity;
      beatAt = now();
      await real().noteHeartbeat(HOST, [session()]);
      await base.engine.noteHostEvent({ type: "host.heartbeat", hostId: HOST });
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
