import {
  PROTOCOL_VERSION,
  agentVersionState,
  type AgentDiagnostic,
  type AgentTerminalAbility,
  type AgentUsage,
  type AgentVersionState,
  type AiPrograms,
  type Heartbeat,
  type HookState,
  type Listener,
  type MuxSession,
  type UpdateStatus,
} from "@pdmux/protocol";
import { cutText } from "../common/text-cut";
import { normalizeAccountLabels, textLength, withAccounts } from "@pdmux/core";
import type { Host } from "./host.entity";
import type { HostService, ProbeKind } from "./host-service.entity";
import type { ServiceExposure } from "../integrations/service-exposure.entity";
import type { HostVmView } from "../vm/host-vms.service";
import type { HostSession } from "../terminal/session-renames";
import { mcpCeilingFor, type ScopedSession } from "../fleet/session-scope";
import { MCP_TIER_OF_KEY, minTier, type McpTier } from "../mcp/mcp-tier";

/**
 * Shapes the sidebar reads. Kept as pure functions over rows + the stored
 * heartbeat so "what the card shows" is testable without a database or a socket.
 */

export type ProbeStatus = "up" | "down" | "unknown";

export interface HostServiceView {
  id: string;
  label: string;
  port: number;
  probe: ProbeKind;
  path: string;
  urlTemplate: string | null;
  sortOrder: number;
  /** Off keeps the row but stops the probe and hides it from the launcher. */
  enabled: boolean;
  status: ProbeStatus;
  latencyMs: number | null;
  /** Active public hostname, if this service is routed through a managed provider. */
  exposure: {
    id: string;
    provider: "cloudflare";
    url: string;
    mode: "access" | "public";
    status: "pending" | "protected" | "public" | "error";
  } | null;
}

export interface HostView {
	/** What the host's agent says of its terminals (`hello.terminal`). */
	terminal: AgentTerminalAbility;
  id: string;
  label: string;
  address: string | null;
  /**
   * Where the host says it can be reached, from its own `hello` — `null` until an
   * agent new enough to report it has connected.
   *
   * ⚠ The operator's `address` still wins wherever they have set one. This is the
   * answer for a host nobody has described yet, and it is the only one available:
   * a server sees the far end of a socket, and the agent dials out.
   */
  agentAddress: string | null;
  description: string | null;
  tags: string[];
  sortOrder: number;
  enabled: boolean;
  agentVersion: string | null;
  /** Newest published build FOR THIS HOST's os/arch — not "the newest release". */
  latestAgentVersion: string | null;
  /** current / outdated / ahead / unknown / incompatible. Advisory, never a gate. */
  agentVersionState: AgentVersionState;
  /** Progress or outcome of the last remote update, straight from the agent. */
  lastUpdate: UpdateStatus | null;
  os: string | null;
  distributionId: string | null;
  iconMode: Host["iconMode"];
  iconKey: string | null;
  iconImageId: string | null;
  arch: string | null;
  capabilities: string[];
  connectorCapabilities: { cloudflared: boolean };
  lastSeenAt: string | null;
  online: boolean;
  connected: boolean;
  resource: Heartbeat["resource"] | null;
  /**
   * When the host made the report `sessions` is from, in epoch seconds by ITS clock, as every time in a session's
   * `activity` is; null before the first one. For how long ago something was there, whatever the two clocks say.
   */
  reportedAt: number | null;
  /**
   * How far the host's clock is behind the server's, in ms (negative: ahead); 0 when they agree, null before the first
   * report. To compare a time of the host's with one of the server's (`host-clock.ts`, `viewClock`).
   */
  clockBehindMs: number | null;
  /** Live sessions; a tmux session renamed through pdmux lists the names it had (`SessionRenames`). */
  sessions: HostSession[];
  /**
   * The live usage rows. A row whose source named no account carries the host's own
   * label for that provider as `account`, so every reader groups by one rule.
   */
  usage: AgentUsage[];
  /** A person's label for the account each AI CLI here bills to, by provider id. */
  accountLabels: Record<string, string>;
  /** Degraded capabilities the agent reported (git missing, PTY fallback, …).
   *  Carried to the card on purpose: in `doctor` output on the host, nobody sees
   *  them until they already suspect a problem. */
  diagnostics: AgentDiagnostic[];
  services: HostServiceView[];
  /**
   * How many directories this host's agent is actually told to scan for git
   * checkouts — its own rows if it has any, the fleet list otherwise.
   *
   * ⚠ IT IS THE EFFECTIVE COUNT, NOT THE ROW COUNT, and it is here so the git
   * dock can stop saying one sentence about three situations. `git.noRepos`
   * reads as "wait a moment", so a host that was never given a path looked,
   * for ever, like a host still working on it. Zero here means
   * nobody has said where to look; the paths themselves stay off this payload.
   */
  gitRootCount: number;
  /**
   * TCP ports the agent found the host listening on — discovered, not registered.
   *
   * ⚠ THREE STATES, AND THE UI MUST RENDER THEM AS THREE. `null` is an agent too
   * old to report ports at all; `[]` is an agent that looked and found none; a
   * list is what it found. The middle and the first looked identical for a while
   * — the contract used to default the absence to `[]` during parsing — and the
   * dashboard told a host's owner "nothing is listening here" about a host that
   * had never been asked.
   *
   * A fourth case hides inside `[]`: an agent that has no way to enumerate ports
   * on its platform. That one is separated by its `listeners.unavailable`
   * diagnostic, not by this field.
   */
  listeners: Listener[] | null;
  /**
   * The AI CLIs the agent last reported installed, with versions (and opencode's
   * models). `null` is an agent that has not said — older, or its first look has not
   * arrived — and must not read as "none installed"; `programs: []` is that answer.
   */
  aiPrograms: AiPrograms | null;
  /**
   * Whether each AI CLI has pdmux's hooks, as the agent last reported it. `null` is an
   * agent that has not said (older, or its first reading has not arrived) and means
   * "unknown", never "absent".
   */
  hookState: HookState | null;
  /**
   * The machine behind this host, when a VM provider manages it — its power state, the one
   * change in flight and who asked for it. Absent for a host no provider knows about.
   */
  vm?: HostVmView;
}

/**
 * A host is "online" when its last heartbeat is recent enough. Being liberal here
 * (3 missed beats) matters: a card that flickers offline on one slow beat trains
 * people to ignore the state entirely.
 */
export function isOnline(lastSeenAt: Date | null, heartbeatSec: number, now: number): boolean {
  if (!lastSeenAt) return false;
  return now - lastSeenAt.getTime() <= Math.max(15, heartbeatSec * 3) * 1000;
}

/**
 * Join each registered service to the probe result the agent reported for it.
 *
 * The agent echoes the server-assigned service id, so this is an id join rather
 * than a port match — two services may legitimately share a port (different paths)
 * and matching on port silently showed one service's state on the other's row.
 */
export function joinServiceProbes(
  services: HostService[],
  heartbeat: Heartbeat | null,
  exposures: ServiceExposure[] = [],
): HostServiceView[] {
  const probes = new Map((heartbeat?.services ?? []).map((p) => [p.id, p]));
  const exposureByService = new Map(exposures.map((exposure) => [exposure.serviceId, exposure]));
  return [...services]
    .sort((a, b) => a.sortOrder - b.sortOrder || a.label.localeCompare(b.label))
    .map((service) => {
      const probe = probes.get(service.id);
      const exposure = exposureByService.get(service.id);
      return {
        id: service.id,
        label: service.label,
        port: service.port,
        probe: service.probe,
        path: service.path,
        urlTemplate: service.urlTemplate,
        sortOrder: service.sortOrder,
        enabled: service.enabled,
        // No probe result is "unknown", never "down": an agent that does not
        // support probing must not paint every service red.
        status: probe?.status ?? "unknown",
        latencyMs: probe?.latencyMs ?? null,
        exposure: exposure ? {
          id: exposure.id,
          provider: "cloudflare",
          url: `https://${exposure.hostname}`,
          mode: exposure.mode,
          status: exposure.status,
        } : null,
      };
    });
}

export function toHostView(
  host: Host,
  services: HostService[],
  options: {
    gitRootCount: number;
    heartbeatSec: number;
    now: number;
    connected: boolean;
    /** `HostView.clockBehindMs`, from the only side that knows when the reports arrived. */
    clockBehindMs?: number | null;
	terminal?: AgentTerminalAbility;
    /**
     * Resolved by the caller, which is the only side that can ask the release
     * lookup. Passing the answer rather than the service keeps this file a pure
     * function of rows — and the comparison itself stays in `@pdmux/protocol`, so
     * the API, the browser and the Go agent cannot reach three different verdicts.
     */
    latestAgentVersion: string | null;
    exposures?: ServiceExposure[];
    /** Adds what the API knows about the live sessions — the names pdmux renamed each from. */
    annotateSessions?: (sessions: MuxSession[]) => HostSession[];
  },
): HostView {
  const heartbeat = host.lastHeartbeat;
  return {
    id: host.id,
    label: host.label,
    address: host.address,
    agentAddress: host.agentAddress ?? null,
    description: host.description,
    tags: host.tags ?? [],
    sortOrder: host.sortOrder,
    enabled: host.enabled,
    agentVersion: host.agentVersion,
    latestAgentVersion: options.latestAgentVersion,
    agentVersionState: agentVersionState({
      agentVersion: host.agentVersion,
      protocolVersion: host.agentProtocolVersion ?? null,
      latest: options.latestAgentVersion,
      protocolVersionSupported: PROTOCOL_VERSION,
    }),
    lastUpdate: host.lastUpdate ?? null,
    os: host.os,
    distributionId: host.distributionId ?? null,
    iconMode: host.iconMode ?? "auto",
    iconKey: host.iconKey ?? null,
    iconImageId: host.iconImageId ?? null,
    arch: host.arch,
    capabilities: host.capabilities ?? [],
    connectorCapabilities: { cloudflared: host.connectorCapabilities?.cloudflared === true },
    lastSeenAt: host.lastSeenAt ? host.lastSeenAt.toISOString() : null,
    online: isOnline(host.lastSeenAt, options.heartbeatSec, options.now),
    connected: options.connected,
	terminal: options.terminal ?? { nativeSessions: false, screenProtocol: 0 },
    resource: heartbeat?.resource ?? null,
    reportedAt: heartbeat?.ts ?? null,
    clockBehindMs: options.clockBehindMs ?? null,
    sessions: options.annotateSessions ? options.annotateSessions(heartbeat?.sessions ?? []) : heartbeat?.sessions ?? [],
    usage: withAccounts(heartbeat?.usage ?? [], host.accountLabels),
    accountLabels: normalizeAccountLabels(host.accountLabels),
    diagnostics: heartbeat?.diagnostics ?? [],
    services: joinServiceProbes(services, heartbeat, options.exposures),
    gitRootCount: options.gitRootCount,
    // ⚠ `?? null`, NOT `?? []`: the absence is the answer for an older agent.
    listeners: heartbeat?.listeners ?? null,
    aiPrograms: host.aiPrograms ?? null,
    hookState: host.hookState ?? null,
  };
}

/**
 * Turn a full ordered id list into sortOrder assignments.
 *
 * Ids outside the caller's scope come back as `missing` instead of being written:
 * a reorder is a mutation, and silently accepting a foreign id would confirm that
 * it exists.
 */
export function orderAssignments(
  ids: string[],
  scopeIds: Set<string>,
): { assignments: { id: string; sortOrder: number }[]; missing: string[] } {
  const missing = ids.filter((id) => !scopeIds.has(id));
  const seen = new Set<string>();
  const assignments: { id: string; sortOrder: number }[] = [];
  for (const id of ids) {
    if (missing.includes(id) || seen.has(id)) continue;
    seen.add(id);
    assignments.push({ id, sortOrder: assignments.length });
  }
  return { assignments, missing };
}

/** The most characters of a question's text (`activity.ask.text`) the browser's host list carries. */
export const BROWSER_ASK_TEXT_MAX = 512;

/** What the browser is sent of an ask: no questions, the text cut, `truncated` when either lost something. */
function browserAsk(ask: Record<string, unknown>): Record<string, unknown> {
  const text = typeof ask.text === "string" ? ask.text : "";
  const questions = Array.isArray(ask.questions) ? ask.questions : [];
  if (questions.length === 0 && textLength(text) <= BROWSER_ASK_TEXT_MAX) return ask;
  return { ...ask, text: cutText(text, BROWSER_ASK_TEXT_MAX).text, questions: [], truncated: true };
}

/**
 * Whether a reader at this tier reads the host paths a host view or a run holds: the path
 * of an AI CLI's transcript (`activity.conversation.transcript`, a run step's
 * `transcriptPath`). The `operate` tier and above, as for typing into a session through
 * MCP; a reader at `read` sees the conversation's id and not where it lives.
 */
export function readsHostPaths(tier: McpTier): boolean {
  return tier !== "read";
}

/**
 * The tier a request on the dashboard's API reads at, on the MCP ladder: the person's ceiling
 * in this scope (`mcpCeilingFor`: a fleet administrator or the owner of a personal fleet is
 * `admin`, any other member `read`), lowered to its API key's tier when it came with one.
 */
export function readerTierOf(session: ScopedSession & { apiKey?: { tier: keyof typeof MCP_TIER_OF_KEY } }): McpTier {
  const ceiling = mcpCeilingFor(session);
  return session.apiKey ? minTier(ceiling, MCP_TIER_OF_KEY[session.apiKey.tier]) : ceiling;
}

/** What a reader gets of the paths a host view holds. Left out, a path goes. */
export interface HostPathsShown {
  /** The path of an AI CLI's transcript. */
  hostPaths?: boolean;
  /** The agent's own file in `hookState`, which the command that repairs the hooks is made of. */
  hookBinary?: boolean;
}

/**
 * What a request on the dashboard's API reads of them. A person signed in reads the agent's file at any tier: the host
 * screen shows them the command to run. An API key reads it from `operate` up, as it does the other host paths.
 */
export function hostPathsFor(session: Parameters<typeof readerTierOf>[0]): Required<HostPathsShown> {
  const hostPaths = readsHostPaths(readerTierOf(session));
  return { hostPaths, hookBinary: hostPaths || !session.apiKey };
}

/**
 * An activity without the host's paths in it: the transcript's, and the file of a plan an AI CLI asks about
 * (`ask.path`; its kind and text stay). The same object when it has neither.
 */
export function withoutTranscript<T extends object>(activity: T): T;
export function withoutTranscript(activity: Record<string, unknown>): Record<string, unknown> {
  let next = activity;
  const conversation = activity.conversation;
  if (conversation && typeof conversation === "object" && "transcript" in conversation) {
    const { transcript: _path, ...rest } = conversation as Record<string, unknown>;
    next = { ...next, conversation: rest };
  }
  const ask = activity.ask;
  if (ask && typeof ask === "object" && "path" in ask) {
    const { path: _plan, ...rest } = ask as Record<string, unknown>;
    next = { ...next, ask: rest };
  }
  return next;
}

/**
 * A host view as it goes to a browser or the desktop app: what an AI CLI asks keeps its
 * kind, tool and path, drops its `questions` and has its text cut to
 * `BROWSER_ASK_TEXT_MAX` characters, marked `truncated` when anything was dropped or cut.
 * An AI CLI's transcript path and the agent's own file stay only for a viewer who reads them
 * (`hostPathsFor`); left out, they go.
 *
 * ⚠ EVERY HOST VIEW A BROWSER OR THE DESKTOP APP RECEIVES PASSES HERE: the host list, the
 * single host, and the desktop's own answers for both. The dashboard polls the list, and an
 * asked plan is up to 8 KiB plus four questions of eight options per waiting session, every
 * poll; no screen reads more than the start of it. The engine and MCP read the services'
 * views, which keep the whole ask: a workflow step may need all of it. Taking a view that
 * has passed here again changes nothing, so a route may apply it to a view it was handed.
 */
export function hostViewForBrowser<T>(given: T, options: HostPathsShown = {}): T {
  if (!given || typeof given !== "object") return given;
  const view = options.hookBinary ? given : withoutHookBinary(given);
  const sessions = (view as { sessions?: unknown }).sessions;
  if (!Array.isArray(sessions)) return view;
  let changed = false;
  const cut = sessions.map((session: unknown) => {
    const activity = session && typeof session === "object" ? (session as { activity?: unknown }).activity : undefined;
    if (!activity || typeof activity !== "object") return session;
    let next = activity as Record<string, unknown>;
    const ask = next.ask;
    if (ask && typeof ask === "object") {
      const shown = browserAsk(ask as Record<string, unknown>);
      if (shown !== ask) next = { ...next, ask: shown };
    }
    if (!options.hostPaths) next = withoutTranscript(next);
    if (next === activity) return session;
    changed = true;
    return { ...(session as object), activity: next };
  });
  return changed ? { ...view, sessions: cut } : view;
}

/** A host view whose hook state does not say where the agent's file is or which account runs it; the same object when it does not say. */
function withoutHookBinary<T extends object>(view: T): T {
  const state = (view as { hookState?: unknown }).hookState;
  if (!state || typeof state !== "object" || !("bin" in state || "user" in state)) return view;
  const { bin: _path, user: _account, ...rest } = state as Record<string, unknown>;
  return { ...view, hookState: rest };
}
