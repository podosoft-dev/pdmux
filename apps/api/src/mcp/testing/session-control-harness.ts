import { mock, type Mock } from "bun:test";

import type { AgentDownstream, AgentTerminalAbility, MuxSession } from "@pdmux/protocol";

import type { AgentExecService } from "../../agents/agent-exec.service";
import type { AgentRegistryService } from "../../agents/agent-registry.service";
import { AutomationSlot } from "../../automation/automation-slot.entity";
import { AutomationSlots } from "../../automation/automation-slots";
import { SessionAutomationChoice } from "../../automation/session-automation-choice.entity";
import { SessionAutomation } from "../../automation/session-automation.entity";
import { SessionDispatch } from "../../automation/session-dispatch.entity";
import { SessionDispatchService } from "../../automation/session-dispatch.service";
import { ORG } from "../../claims/testing/claims-harness";
import { AppException } from "../../common/app-exception";
import { FLEET_SETTING_DEFAULTS } from "../../fleet/fleet-settings";
import { Host } from "../../hosts/host.entity";
import type { HostsService } from "../../hosts/hosts.service";
import type { McpUserIdentity } from "../user-mcp-keys.service";
import { notesHarness, type NotesHarness } from "../../notes/testing/notes-harness";
import { TerminalMuxController } from "../../terminal/terminal-mux.controller";
import { ApiFleetGateway } from "../fleet-gateway";

/** A tmux session as the host's server holds it. `history` is above `screen`, both oldest first. */
export interface Pane {
  id: string;
  name: string;
  history: string[];
  screen: string[];
  alternate: boolean;
  createdAt?: number;
}

/** A session of the native engine. */
export interface Engine {
  id: string;
  name: string;
  lines: string[];
  screenOnly: boolean;
}

export interface ControlHarness extends NotesHarness {
  dispatch: SessionDispatchService;
  gateway: ApiFleetGateway;
  audit: Mock<(entry: { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> }) => void>;
  panes: Pane[];
  engines: Engine[];
  state: { serverOn: boolean; connected: boolean; paused: boolean; openByDefault: boolean; ability: AgentTerminalAbility; killFails: boolean };
  /** Every tmux command the host ran. */
  commands: string[][];
  renamed: unknown[];
  /** Runs while the host is ending a session, before it is gone. */
  whileEnding: Array<() => Promise<void>>;
  /** The host's report, as it would send it now. */
  beat(hostId: string): Promise<void>;
  /** A person types into the session this lease holds. */
  personTypes(leaseId: string): Promise<void>;
}

export function identity(tier: McpUserIdentity["effectiveTier"]): McpUserIdentity {
  return { keyId: "tok-1", userId: "user-1", organizationId: ORG, tier, effectiveTier: tier, keyName: "laptop", canApprove: false, credential: "mcp-token" };
}

const ok = { code: "", exitCode: 0, stdout: "", stderr: "", truncated: false };
const failed = (stderr: string): typeof ok => ({ ...ok, exitCode: 1, stderr });

/**
 * The gateway over the real dispatch, lease, note and tmux-control services and a real database. Only the host is stood in
 * for: its tmux server and its session engine, which refuse what the real ones refuse (an unknown id, a name in use).
 */
export async function controlHarness(tier: McpUserIdentity["effectiveTier"] = "operate"): Promise<ControlHarness> {
  const base = await notesHarness();
  const rows = base.db.getRepository(Host);
  const panes: Pane[] = [];
  const engines: Engine[] = [];
  const state = { serverOn: true, connected: true, paused: false, openByDefault: true, ability: { nativeSessions: true, screenProtocol: 1, renameSessions: true, dispatch: true } as AgentTerminalAbility, killFails: false };
  const commands: string[][] = [];
  const renamed: unknown[] = [];
  const whileEnding: Array<() => Promise<void>> = [];
  const listeners = new Set<(hostId: string, frame: unknown) => void>();

  const hosts = {
    async get(organizationId: string, id: string): Promise<Host> {
      // Postgres finds a uuid in any case; SQLite compares the text.
      const host = await rows.findOne({ where: { id: id.toLowerCase(), organizationId } });
      if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      return host;
    },
    async list(organizationId: string): Promise<Array<{ id: string; sessions: MuxSession[] }>> {
      const found = await rows.find({ where: { organizationId } });
      return found.map((host) => ({ id: host.id, sessions: (host.lastHeartbeat as { sessions?: MuxSession[] } | null)?.sessions ?? [] }));
    },
  };

  const beat = (hostId: string): Promise<void> => base.report(hostId, [
    ...panes.map((pane): MuxSession => ({ name: pane.name, tmuxId: pane.id, attached: 1, windows: 2, ...(pane.createdAt ? { createdAt: pane.createdAt } : {}) })),
    ...engines.map((engine): MuxSession => ({ name: engine.name, backend: "native", sessionId: engine.id, attached: 0, windows: 1, foregroundProgram: "vim" })),
  ]);

  async function tmux(args: string[]): Promise<typeof ok> {
    commands.push(args);
    const target = args[args.indexOf("-t") + 1];
    const pane = panes.find((candidate) => candidate.id === target || candidate.name === target);
    if (args[0] === "list-sessions") return { ...ok, stdout: panes.map((p) => `${p.id}|${p.name}\n`).join("") };
    if (!pane) return failed(`can't find session: ${target}`);
    if (args[0] === "rename-session") {
      const name = args[args.length - 1] as string;
      if (panes.some((other) => other !== pane && other.name === name)) return failed(`duplicate session: ${name}`);
      pane.name = name;
      return ok;
    }
    if (args[0] === "kill-session") {
      for (const step of whileEnding) await step();
      if (state.killFails) return failed("server exited unexpectedly");
      panes.splice(panes.indexOf(pane), 1);
      return ok;
    }
    if (args[0] === "display-message") return { ...ok, stdout: `${pane.history.length} ${pane.alternate ? 1 : 0}\n` };
    if (args[0] === "capture-pane") {
      // `-S -n` starts n rows above the screen and `-E -m` ends at the m-th row above it, both rows included.
      const all = [...pane.history, ...pane.screen];
      const above = (flag: string): number | null => (args.includes(flag) ? -Number(args[args.indexOf(flag) + 1]) : null);
      const end = above("-E");
      const lines = all.slice(Math.max(0, pane.history.length - (above("-S") ?? 0)), end === null ? all.length : pane.history.length - end + 1);
      return { ...ok, stdout: lines.map((line) => `${line}\n`).join("") };
    }
    return failed(`unknown command: ${args[0]}`);
  }

  function answer(hostId: string, frame: Extract<AgentDownstream, { type: "terminal" }>["frame"]): void {
    if (frame.type !== "session-control") return;
    const engine = engines.find((candidate) => candidate.id === frame.sessionId);
    const result = { type: "session-result", termId: frame.termId, lines: [] as string[], screenOnly: false, name: "", error: "" };
    if (!engine) result.error = "SESSION_NOT_FOUND";
    else if (frame.action === "history") Object.assign(result, { lines: engine.lines, screenOnly: engine.screenOnly });
    else if (frame.action === "terminate") engines.splice(engines.indexOf(engine), 1);
    else if (engines.some((other) => other !== engine && other.name === frame.name)) result.error = "SESSION_EXISTS";
    else result.name = engine.name = frame.name ?? "";
    queueMicrotask(() => { for (const listener of listeners) listener(hostId, result); });
  }

  const registry = {
    isConnected: () => state.connected,
    isReady: () => state.connected,
    terminalAbility: () => state.ability,
    onTerminalFrame(listener: (hostId: string, frame: unknown) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    sendToHost(hostId: string, message: AgentDownstream): boolean {
      if (!state.connected) return false;
      if (message.type === "terminal") answer(hostId, message.frame);
      return true;
    },
  };

  const exec = {
    async run(organizationId: string, hostId: string, input: { command: string; args?: string[] }): Promise<typeof ok> {
      await hosts.get(organizationId, hostId);
      if (!state.connected) throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
      return input.command === "tmux" ? tmux(input.args ?? []) : failed("not tmux");
    },
  };

  const slots = new AutomationSlots(base.db, base.db.getRepository(AutomationSlot), () => base.clock.now);
  const dispatch = new SessionDispatchService(
    { dispatches: base.db.getRepository(SessionDispatch), choices: base.db.getRepository(SessionAutomationChoice), automations: base.db.getRepository(SessionAutomation) },
    slots,
    hosts,
    { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: state.paused, automatedInputDefault: state.openByDefault }) },
    registry,
    { async enqueue(): Promise<void> {} },
    async () => state.serverOn,
    () => base.clock.now,
  );
  const mux = new TerminalMuxController(exec as unknown as AgentExecService, registry as unknown as AgentRegistryService, hosts as unknown as HostsService, (event) => renamed.push(event));
  let made = 0;
  const audit: ControlHarness["audit"] = mock();
  const gateway = new ApiFleetGateway(identity(tier), {
    hosts: hosts as never,
    metrics: {} as never,
    git: {} as never,
    hostServices: {} as never,
    exec: {} as never,
    updates: {} as never,
    enrollments: {} as never,
    origin: "http://localhost:5001",
    scopeLabel: "my fleet",
    audit,
    sessions: dispatch,
    notes: { service: base.notes, nameOf: async () => "Kim" },
    terminal: {
      mux,
      nameOf: async () => "Kim",
      async report(hostId: string): Promise<boolean> {
        await beat(hostId);
        return true;
      },
      client: {
        async createSession(_caller: unknown, _hostId: string, name: string): Promise<{ sessionId: string; name: string }> {
          const id = `cccccccc-cccc-4ccc-8ccc-${String(++made).padStart(12, "0")}`;
          engines.push({ id, name, lines: ["$ "], screenOnly: false });
          return { sessionId: id, name };
        },
        async pressKeys(): Promise<void> {},
      },
    } as never,
  });
  async function personTypes(leaseId: string): Promise<void> {
    const slot = await slots.byHolder(leaseId, "lease");
    if (!slot) throw new Error("no such lease");
    await slots.markIntervened(slot.id, new Date(base.clock.now));
  }
  return Object.assign(base, { dispatch, gateway, audit, panes, engines, state, commands, renamed, whileEnding, beat, personTypes });
}
