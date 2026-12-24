import { hostInWorkflowScope, mayHaveProgram, type WorkflowDefinition } from "@pdmux/core";

import type { AiCliNotReady } from "../ai-cli-installs/ai-cli-readiness";
import type { PickFull } from "../automation/automation-slots";
import { creationTime } from "../automation/same-session";
import { sessionKeyOf, type DispatchBackend } from "../automation/session-dispatch.service";
import { chosenFirst, whyNotFree, type PoolAsk, type SessionRefusal } from "../automation/session-pool";
import { cutText } from "../common/text-cut";
import type { HostView } from "../hosts/host-view";
import type { HostSession } from "../terminal/session-renames";
import type { HostTurns } from "./host-turns";
import type { AccountUsage, UsageLeft } from "./host-usage";

/**
 * One look of a `session.pick` at the hosts it may use: which are in its reach and why one of them has no session for it
 * (`hostsInReach`), the sessions it may take (`PickLook.candidates`), the order it tries them in (`orderCandidates`), and,
 * once it tried them, why it did not take the others (`PickLook.skippedOutput`).
 *
 * ⚠ LOOKING HOLDS NOTHING AND WRITES NOTHING. All of it takes the hosts as they were read and a step's config, and no run, so
 * whatever else asks what a pick would find asks here and gets the pick's own answer. Only the engine takes a session.
 *
 * ⚠ WHAT MAY BE TAKEN AND WHY NOT ARE ONE ANSWER: a session is a candidate because `whyNotFree` has nothing against it, and
 * the reason shown for another is what that said.
 */

export interface PickCandidate {
  hostId: string;
  hostLabel: string;
  backend: DispatchBackend;
  sessionKey: string;
  name: string;
  /** When it was created (`same-session.ts`). Kept with the pick, for a retry or a continue to compare. */
  createdAt: number | null;
}

/**
 * Why no session was taken on a host. `keep-free`: no more are free than the step leaves to people. `account-busy`: another
 * run drives the account its AI CLI uses there. `behind`: it had one, and another host came first. The `open-` ones and `busy` only
 * where the step may open a session (`session-open.ts`): none is opened there, because it failed a moment ago, the host's agent
 * cannot, sessions nobody decided for take no automated input, or the host is too loaded. `sessions-left`: the workflow would have a
 * place there, but for sessions its runs opened and left behind. `CREDENTIALS_…`, with `open` too: something the host should have to
 * sign in with has not arrived there, or could not be delivered, and a new session would keep going without it. `used-up` and
 * `ai-resting` where the step chooses an AI (`pick-ai.ts`): its account has too little left there, or it failed there a moment ago.
 * The other two `program-` ones only where the version of the AI CLI is set for the host: it is not there yet, or says that nobody
 * signed it in.
 */
export type HostSkipReason = "offline" | "disabled" | "program-missing" | "program-installing" | "program-signed-out" | "no-session" | "keep-free" | "host-limit" | "account-busy" | "behind" | "open-failed" | "open-unsupported" | "open-off" | "busy" | "sessions-left" | "CREDENTIALS_PENDING" | "CREDENTIALS_FAILED" | "used-up" | "ai-resting";

/** `taken`: somebody else took hold of it as this step was about to. */
export type SessionSkipReason = SessionRefusal | "taken";

export interface SkippedSession {
  name: string;
  reason: SessionSkipReason;
  /** What the agent judged it to be in; null when it could not. */
  state: string | null;
}

export interface SkippedHost {
  hostId: string;
  hostLabel: string;
  reason: HostSkipReason;
  /** What its account had left, for a host that was `behind` in a pick that goes by it; null when nobody measured it. */
  usage?: UsageLeft | null;
  /** The sessions that could not be taken. None for a host that was not looked into (offline, disabled, program missing). */
  sessions: SkippedSession[];
  /** How many more there were than are listed. */
  sessionsMore?: number;
}

/** What a pick's output says of the hosts in its reach that it did not take. A type, not an interface: it is kept as plain JSON. */
export type SkippedOutput = { skipped: SkippedHost[]; skippedMore?: number };

/** How much of it is written down: a run is kept for weeks, and an organization can have hundreds of hosts. */
export const SKIPPED_HOSTS_MAX = 20;
export const SKIPPED_SESSIONS_MAX = 10;
export const SKIPPED_NAME_MAX = 64;

/** What a `session.pick` asks of a session; the program is the one that runs in it, so an empty shell has none. */
export function poolAsk(config: Record<string, unknown>): PoolAsk {
  const want = config.want === "idle" ? "idle" : "shell";
  return { want, chosenOnly: config.offered === "chosen", profile: want === "idle" && typeof config.program === "string" ? config.program : null };
}

/** What a `session.pick` is to start in the session; null when it does not say. */
export function poolStart(config: Record<string, unknown>): { want: PoolAsk["want"]; program: string | null } {
  return { want: poolAsk(config).want, program: typeof config.program === "string" ? config.program : null };
}

/** A session as it was last looked at, and what is against it; null when nothing is. */
export interface SeenSession {
  session: HostSession;
  reason: SessionSkipReason | null;
}

export interface HostInReach {
  view: HostView;
  /** Why none of its sessions is a candidate; null when some are. */
  reason: HostSkipReason | null;
  /** How many of its sessions are free, with those the step leaves to people. */
  free: number;
  /** None where it was not looked into (offline, disabled, program missing). */
  sessions: SeenSession[];
}

/** What a refused hold says of the host or of the session, by the code it was refused with (`SessionDispatchService.gate`). */
const HOST_REFUSED: Readonly<Record<string, HostSkipReason>> = { HOST_OFFLINE: "offline", HOST_DISABLED: "disabled", SESSION_HOST_LIMIT: "host-limit" };
const SESSION_REFUSED: Readonly<Record<string, SessionSkipReason>> = {
  SESSION_LEASED: "taken",
  SESSION_AUTOMATION_OFF: "automation-off",
  AUTOMATION_DISABLED: "automation-off",
  AUTOMATION_PAUSED: "automation-off",
  DISPATCH_DISABLED: "automation-off",
};

export class PickLook {
  /** The sessions that may be taken, in the order of `listed`: the ones switched on by themselves first, then the host list's. */
  readonly candidates: PickCandidate[];
  /** The candidates nobody tried yet, with what was seen of each. */
  private readonly untried: Map<PickCandidate, SeenSession>;

  /** `hosts`: `hostsInReach`'s, the step's own: what becomes of its tries is noted in them. */
  constructor(private readonly hosts: HostInReach[]) {
    const free = hosts.flatMap(({ view, reason, sessions }) => (reason === null ? sessions.filter((seen) => seen.reason === null).map((seen) => ({ view, seen, session: seen.session })) : []));
    this.untried = new Map(free.sort(chosenFirst).flatMap(({ view, seen, session }) => {
      const backend: DispatchBackend = session.backend ?? "tmux";
      const sessionKey = sessionKeyOf(session, backend);
      return sessionKey ? [[{ hostId: view.id, hostLabel: view.label, backend, sessionKey, name: session.name, createdAt: creationTime(session) }, seen]] : [];
    }));
    this.candidates = [...this.untried.keys()];
  }

  /** The server refused to hold `candidate`, with this code. */
  refused(candidate: PickCandidate, code: string): void {
    const closed = HOST_REFUSED[code];
    if (closed) this.close(candidate, closed);
    // Any other code: its host cannot take automated input (its agent is too old), so it offers no session.
    else this.tried(candidate, (seen) => { seen.reason = SESSION_REFUSED[code] ?? "not-offered"; });
  }

  /**
   * `candidate` was held and looked at again (`again`), and is no longer one to take; null when it is not there any more, so
   * there is nothing to say of it.
   */
  changed(candidate: PickCandidate, again: SeenSession | null): void {
    this.tried(candidate, (seen, host) => {
      if (again) Object.assign(seen, again);
      else host.sessions.splice(host.sessions.indexOf(seen), 1);
    });
  }

  /** Another run drives the account the step's AI CLI uses on the host of `candidate`. */
  accountBusy(candidate: PickCandidate): void {
    this.close(candidate, "account-busy");
  }

  /** No session is opened on this host either, and why. */
  unopened(hostId: string, reason: HostSkipReason): void {
    const host = this.hosts.find(({ view }) => view.id === hostId);
    if (host) host.reason = reason;
  }

  /** The hosts in reach that were not taken, in the order of the host list; `taken` is the one that was, when one was. */
  skippedOutput(taken: string | null, usage: AccountUsage | null): SkippedOutput {
    const hosts = this.hosts.filter(({ view }) => view.id !== taken);
    const skipped = hosts.slice(0, SKIPPED_HOSTS_MAX).map((host) => this.skippedHost(host, usage));
    return { skipped, ...(hosts.length > skipped.length ? { skippedMore: hosts.length - skipped.length } : {}) };
  }

  private skippedHost({ view, reason: closed, sessions: seen }: HostInReach, usage: AccountUsage | null): SkippedHost {
    const reason = closed ?? ([...this.untried.keys()].some(({ hostId }) => hostId === view.id) ? "behind" : "no-session");
    const against = NOT_LOOKED_INTO.has(reason) ? [] : seen.flatMap(({ session, reason: why }) => (why === null ? [] : [{ name: shown(session.name), reason: why, state: stateOf(session) }]));
    const sessions = against.slice(0, SKIPPED_SESSIONS_MAX);
    return {
      hostId: view.id,
      hostLabel: shown(view.label),
      reason,
      ...(usage && reason === "behind" ? { usage: usage.leftOn(view.id) } : {}),
      sessions,
      ...(against.length > sessions.length ? { sessionsMore: against.length - sessions.length } : {}),
    };
  }

  private close(candidate: PickCandidate, reason: HostSkipReason): void {
    this.tried(candidate, (_seen, host) => { host.reason = reason; });
  }

  private tried(candidate: PickCandidate, note: (seen: SeenSession, host: HostInReach) => void): void {
    const seen = this.untried.get(candidate);
    const host = this.hosts.find(({ view }) => view.id === candidate.hostId);
    if (!seen || !host) return;
    this.untried.delete(candidate);
    note(seen, host);
  }
}

/** The reasons for which a host's sessions were not looked at, or no longer are what its last report said. */
const NOT_LOOKED_INTO: ReadonlySet<HostSkipReason> = new Set<HostSkipReason>(["offline", "disabled", "program-missing", "program-installing", "program-signed-out", "host-limit", "sessions-left"]);

/**
 * The hosts a `session.pick` with `config` may use, in the order of `views`, each with what is against it and its sessions.
 * `programsOf`: the AI CLIs installed on a host, null when that is not known. `notReady`: the hosts on which the one that is
 * asked for cannot be started yet, though it is to be there.
 */
export function hostsInReach(
  views: readonly HostView[],
  scope: WorkflowDefinition["hostScope"],
  config: Record<string, unknown>,
  programsOf: (hostId: string) => string[] | null,
  full: ReadonlyMap<string, PickFull> = new Map(),
  notReady: ReadonlyMap<string, AiCliNotReady> = new Map(),
): HostInReach[] {
  return views.filter((view) => hostInWorkflowScope(view, scope, config)).map((view) => lookAt(view, config, programsOf, full.get(view.id), notReady.get(view.id)));
}

/**
 * `candidates` in the order a pick with this `order` tries them, as a list of its own; any other `order` is `listed`. Those on a
 * host in `prefer` come first, in the order it names them (`readPrefer`). Nothing is added or left out.
 */
export async function orderCandidates<T extends { hostId: string }>(candidates: readonly T[], order: unknown, by: { workflowId: string; turns: Pick<HostTurns, "sort">; usage: AccountUsage; prefer?: readonly string[] }): Promise<T[]> {
  const line = [...candidates];
  if (order === "leastRecent") await by.turns.sort(by.workflowId, line);
  if (order === "mostRemaining") by.usage.sort(line);
  const { prefer = [] } = by;
  return [...prefer.flatMap((hostId) => line.filter((one) => one.hostId === hostId)), ...line.filter((one) => !prefer.includes(one.hostId))];
}

function lookAt(view: HostView, config: Record<string, unknown>, programsOf: (hostId: string) => string[] | null, full: PickFull | undefined, notReady: AiCliNotReady | undefined): HostInReach {
  if (!view.enabled) return { view, reason: "disabled", free: 0, sessions: [] };
  if (!view.online) return { view, reason: "offline", free: 0, sessions: [] };
  if (full) return { view, reason: full === "left" ? "sessions-left" : "host-limit", free: 0, sessions: [] };
  const ask = poolAsk(config);
  // ⚠ UNKNOWN IS NOT "NOT INSTALLED". An agent that does not report its CLIs yet keeps
  // its hosts in play; only a list that leaves the program out excludes one.
  if (ask.want === "shell" && typeof config.program === "string") {
    if (notReady) return { view, reason: notReady, free: 0, sessions: [] };
    if (!mayHaveProgram(programsOf(view.id), config.program)) return { view, reason: "program-missing", free: 0, sessions: [] };
  }
  const sessions = view.sessions.map((session): SeenSession => ({ session, reason: whyNotFree(view, session, ask) }));
  const free = sessions.filter(({ reason }) => reason === null).length;
  // Leave the person `keepFree` sessions of the kind asked for.
  const keepFree = typeof config.keepFree === "number" ? config.keepFree : 0;
  if (free > keepFree) return { view, reason: null, free, sessions };
  return { view, reason: free === 0 ? "no-session" : "keep-free", free, sessions };
}

/**
 * A name from outside as the output keeps it. ⚠ ALREADY AS THE DATABASE KEEPS IT (`cutText`: no NUL, no half character), or
 * what a waiting step reads back would never equal what it sees, and it would be written again with every heartbeat.
 */
export function shown(name: string): string {
  const cut = cutText(name, SKIPPED_NAME_MAX);
  return cut.truncated ? `${cut.text}…` : cut.text;
}

function stateOf({ activity }: HostSession): string | null {
  return activity ? shown(activity.state) : null;
}
