import { compareVersionStrings, type MuxSession, type TerminalClientFrame } from "@pdmux/protocol";
import type { ShareLevel } from "@pdmux/protocol/shares";
import type { DataSource } from "typeorm";
import { ResourceShare } from "../fleet/resource-share.entity";
import type { AccessDecision, AccessService } from "../fleet/access";
import type { ScopedSession } from "../fleet/session-scope";
import { refusesAccess } from "./terminal-access";

/**
 * A terminal opened through a team share (`fleet/access.ts`), as opposed to one on the person's own host.
 *
 * ⚠ TYPING INTO A SESSION IS THAT OS ACCOUNT'S SHELL. So every pane of such a terminal is decided on its
 * own, when it opens and again while it is open (the gateway's access watch):
 *
 * - A share of one native session reaches that `sessionId` and nothing else: no other session, no new
 *   shell or session, and its id is all it holds, so a new session with the same name is not shared.
 * - `view` reads only. The agent is asked to open it `passive`, and the relay drops what would type,
 *   paste, click or resize (`TerminalRelayService`). An agent from before `passive` would let the viewer
 *   size the session, so a view pane is not opened on one at all.
 * - `operate` of a whole host is today's terminal. Any other pane holds the one session it opened, at that
 *   session's own level, also when the host is shared at `view` besides; and it keeps no more than that when
 *   the host's share is taken back or lowered while it is open (`paneGrant`).
 * - A `view` pane on a tmux session names one the host reported, by its id and its name: the agent
 *   reopens a tmux id it does not know as a new native session, which would start a shell.
 */

/**
 * The first agent release that keeps a passive viewer from sizing a session (one size owner per session).
 * ⚠ THE AGENT'S OWN VERSION (`agent/internal/cli/version.go`, its hello's `agentVersion`), NOT THE PRODUCT'S:
 * `passive` came with agent 0.1.49, shipped in pdmux 0.23.0 (0.22.0 shipped 0.1.47; 0.1.48 never shipped).
 */
export const PASSIVE_AGENT_VERSION = "0.1.49";

/** The error a view pane gets on an agent from before `passive`: nothing was sent to the agent. */
export const VIEW_NEEDS_NEWER_AGENT = "TERMINAL_VIEW_UNSUPPORTED";
/** The same answer as a native session that does not exist: it must not say that someone else has it. */
export const NO_SUCH_SESSION = "SESSION_NOT_FOUND";
/**
 * A pane that may name only the sessions the host reported, while there is no report from its current
 * connection: the host is away, or came back and has not reported yet. Nothing was sent to the agent.
 * The pane may be opened again (reconnect) once the host has reported.
 */
export const VIEW_RECONNECT = "TERMINAL_VIEW_RECONNECT";
/** A pane ended because the share that let it open was taken back, lowered past it or left: the session goes on. */
export const PANE_ACCESS_ENDED = "TERMINAL_ACCESS_ENDED";

export function knowsPassive(agentVersion: string | null | undefined): boolean {
  if (typeof agentVersion !== "string" || agentVersion === "") return false;
  const order = compareVersionStrings(agentVersion, PASSIVE_AGENT_VERSION);
  return order === 0 || order === 1;
}

type OpenFrame = Extract<TerminalClientFrame, { type: "open" }>;

/** What a person reaches on a host through team shares. */
export interface TeamReach {
  /** The host's own scope: records are written there, never in the person's. */
  homeScope: string;
  /** The level of a share of the whole host; null when only sessions of it are shared. */
  host: ShareLevel | null;
}

/** The share that let a pane open, as its audit rows name it (`sharedVia` on the HTTP routes). */
export interface PaneVia {
  teamId: string;
  level: ShareLevel;
  homeScope: string;
}

/** What a pane opened through a share may do. */
export interface PaneGrant {
  readOnly: boolean;
  /** Null only with the whole host shared to operate; otherwise the one session the pane may name ("" names none). */
  sessionId: string | null;
  via: PaneVia;
}

export interface TeamTerminalDependencies {
  access: Pick<AccessService, "host" | "session" | "sharingOn">;
  /** The native session ids shared on a host, whatever team; who may use them is the access decision's. */
  sharedSessions(hostId: string): Promise<string[]>;
}

export function teamTerminalDependencies(access: TeamTerminalDependencies["access"], dataSource: DataSource): TeamTerminalDependencies {
  return {
    access,
    sharedSessions: async (hostId) => {
      const rows = await dataSource.getRepository(ResourceShare).find({
        where: { resourceType: "session", hostId },
        select: { id: true, sessionKey: true },
      });
      return [...new Set(rows.map((row) => row.sessionKey).filter((key): key is string => typeof key === "string" && key !== ""))];
    },
  };
}

/** The share a decision grants through, or null when it refuses or is the person's own. Throws what is not a refusal. */
async function sharedLevel(decide: () => Promise<AccessDecision>): Promise<PaneVia | null> {
  try {
    const decision = await decide();
    return decision.via === "team" ? { teamId: decision.teamId, level: decision.level, homeScope: decision.homeScope } : null;
  } catch (error) {
    if (refusesAccess(error)) return null;
    throw error;
  }
}

/**
 * What the person reaches on this host through shares now: the whole host, or sessions of it, or null.
 * Their own scope is not a reach: their own terminals are decided as they always were.
 */
export async function teamReach(deps: TeamTerminalDependencies, session: ScopedSession, hostId: string): Promise<TeamReach | null> {
  // With the switch off nothing is reached through a team, and the check every few seconds reads no share or team.
  if (!(await deps.access.sharingOn())) return null;
  try {
    const decision = await deps.access.host(session, hostId, "view");
    return decision.via === "team" ? { homeScope: decision.homeScope, host: decision.level as ShareLevel } : null;
  } catch (error) {
    if (!refusesAccess(error)) throw error;
  }
  for (const key of await deps.sharedSessions(hostId)) {
    try {
      const decision = await deps.access.session(session, hostId, key, "view");
      if (decision.via === "team") return { homeScope: decision.homeScope, host: null };
    } catch (error) {
      if (!refusesAccess(error)) throw error;
    }
  }
  return null;
}

/** The session a pane names, as a share names it: a native session's id, or "" for anything else. */
export function sessionKeyOf(target: OpenFrame["target"]): string {
  return target.backend === "native" && typeof target.sessionId === "string" ? target.sessionId : "";
}

/** What a pane on a session reaches now: its level (the higher of the host's and the session's share) and the host's own. */
export interface PaneLevel {
  level: ShareLevel;
  /** The level of a share of the whole host; null when only sessions of it are shared. */
  host: ShareLevel | null;
  via: PaneVia;
}

/** The level a pane on `target` has now, or null when it has none. */
export async function paneLevel(deps: TeamTerminalDependencies, session: ScopedSession, hostId: string, sessionKey: string): Promise<PaneLevel | null> {
  const host = await sharedLevel(() => deps.access.host(session, hostId, "view"));
  const via = sessionKey === "" ? host : await sharedLevel(() => deps.access.session(session, hostId, sessionKey, "view"));
  return via === null ? null : { level: via.level, host: host?.level ?? null, via };
}

/**
 * What a pane on `sessionKey` may do at `found`. ⚠ ONLY A WHOLE HOST SHARED TO OPERATE NAMES OTHER SESSIONS
 * from a pane (end, rename, read the history of): with the host at `view` and one session at `operate`, the
 * pane types into that session and controls that session alone.
 */
export function paneGrant(found: PaneLevel, sessionKey: string): PaneGrant {
  return { readOnly: found.level === "view", sessionId: found.host === "operate" ? null : sessionKey, via: found.via };
}

/**
 * Why a pane on `target` may not open without the whole host shared to operate, or null when it may: only a session that
 * exists, named by its key, or a tmux session the agent connected now reported. A shell or a session that would be
 * started is refused. `sessionOnly`: no share of the host at all, only of sessions. Also asked of a pane whose share went
 * down to view while it was open (`PdmuxGateway`), which ends rather than reads on a shell it may no longer open.
 */
export async function refusedWithoutHost(
  target: OpenFrame["target"],
  sessionKey: string,
  sessionOnly: boolean,
  reported: () => Promise<readonly MuxSession[] | null>,
): Promise<string | null> {
  if (target.kind !== "session") return NO_SUCH_SESSION;
  if (target.backend === "native" || sessionOnly) return sessionKey === "" ? NO_SUCH_SESSION : null;
  // A tmux session by name alone is created when it is missing, and a tmux id the agent does not
  // know is reopened as a new native session: only one the host reported, under its own name, in a
  // report from the agent that is connected now (a stored one may list a session gone since).
  const now = await reported();
  if (now === null) return VIEW_RECONNECT;
  return reportedTmux(now, target.tmuxId, target.session) ? null : NO_SUCH_SESSION;
}

/**
 * Why a view pane may not attach native session `sessionKey`, or null when the agent connected now reported it running.
 *
 * ⚠ AN ATTACH BY ID CAN START A SESSION. After the host restarted, the agent reopens a session it remembers under the
 * same id (`agent/internal/session/engine.go`, restorable), which starts a shell for somebody who may only read. So a
 * viewer attaches only what the agent connected now reported (a stored report may be from before the restart), and a
 * session it does not list gets the answer of one that is gone. Left: a session that ends between two reports; closing
 * that needs the agent to know a viewer's pane. A whole host shared to operate, and the owner, open as before.
 */
async function notRunningForViewer(sessionKey: string, reported: () => Promise<readonly MuxSession[] | null>): Promise<string | null> {
  const now = await reported();
  if (now === null) return VIEW_RECONNECT;
  return now.some((session) => session.backend === "native" && session.sessionId === sessionKey) ? null : NO_SUCH_SESSION;
}

/** Whether the host's last report lists this tmux session, by id and by name. */
function reportedTmux(reported: readonly MuxSession[], tmuxId: string | undefined, name: string | undefined): boolean {
  if (typeof tmuxId !== "string" || typeof name !== "string") return false;
  return reported.some((session) => session.backend !== "native" && session.tmuxId === tmuxId && session.name === name);
}

export type OpenDecision = { ok: true; frame: OpenFrame; grant: PaneGrant } | { ok: false; message: string };

/**
 * Decides one `open` of a terminal reached through a share, and rewrites it to what the share allows.
 * `passiveKnown` is whether the host's agent keeps a passive viewer from sizing the session.
 */
export async function decideOpen(
  deps: TeamTerminalDependencies,
  session: ScopedSession,
  hostId: string,
  frame: OpenFrame,
  passiveKnown: boolean,
  /**
   * The sessions the host reported last (its heartbeat); asked for a view pane and for a tmux pane that is not the whole
   * host's to operate. Null when the host is not connected or has not reported since its connection began (`VIEW_RECONNECT`).
   */
  reported: () => Promise<readonly MuxSession[] | null> = async () => [],
): Promise<OpenDecision> {
  const target = frame.target;
  const sessionKey = sessionKeyOf(target);
  const found = await paneLevel(deps, session, hostId, sessionKey);
  if (!found) return { ok: false, message: NO_SUCH_SESSION };
  const view = found.level === "view";
  const hostOperate = found.host === "operate";
  // Only a whole host shared to operate opens what does not exist yet: a shell, or a new session.
  if (!hostOperate) {
    const refused = await refusedWithoutHost(target, sessionKey, found.host === null, reported);
    if (refused !== null) return { ok: false, message: refused };
  }
  if (view && !passiveKnown) return { ok: false, message: VIEW_NEEDS_NEWER_AGENT };
  if (view && sessionKey !== "") {
    const refused = await notRunningForViewer(sessionKey, reported);
    if (refused !== null) return { ok: false, message: refused };
  }
  const rewritten: OpenFrame["target"] = { ...target };
  if (sessionKey !== "" && !hostOperate) rewritten.intent = "attach";
  // Whatever the browser said: a viewer never owns or sizes the session.
  if (view) rewritten.passive = true;
  return { ok: true, frame: { ...frame, target: rewritten }, grant: paneGrant(found, sessionKey) };
}
