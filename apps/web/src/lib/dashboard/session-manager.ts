import { hostIdentity } from "./identity";
import { sessionIconKey, type ActivityTone, type ActivityView, type BackgroundCount, type SessionActivity, type SessionRun, type TerminalSlot, backgroundLeft, describeActivity, hostNow, sessionRun } from "@pdmux/core";
import type { HostView } from "./types";
import { ownerOffline } from "./map";

/** The status filter: "" for every session, otherwise one activity tone. */
export type SessionStatusFilter = "" | "free" | "attention" | "working";

/**
 * Sort order of the status column, in the order a person acts on it: who waits for them,
 * who is working, then the rest, with the empty shells (where new work can go) last but one
 * and the sessions nobody reported on last.
 */
const STATUS_RANK: Record<ActivityTone, number> = { attention: 0, working: 1, typing: 2, ready: 3, ai: 4, program: 5, free: 6 };
const UNREPORTED_RANK = 7;

/**
 * Nothing goes on in the session, so a note that waits there waits until somebody types: an idle CLI with no subagent at
 * work, a shell, another program. The server tells a person by the same rule (`apps/api/src/notes/note-waiting.ts`).
 */
function atRest(activity: (SessionActivity & { background?: BackgroundCount }) | null | undefined): boolean {
  return activity?.state === "shell" || activity?.state === "program" || (activity?.state === "idle" && backgroundLeft(activity, "agents") === 0);
}

export interface ManagedSession {
  key: string;
  hostId: string;
  hostName: string;
  icon?: string;
  identity?: ReturnType<typeof hostIdentity>;
  name: string;
  backend: "native" | "tmux";
  attached: number;
  online: boolean;
  slot: TerminalSlot;
  /** What the session is doing, or null when its host is offline or its agent did not say. */
  activity: ActivityView | null;
  /** Nothing goes on there (`atRest`). False when its host is offline or its agent did not say. */
  resting: boolean;
  /** The workflow run holding the session, unless a person took it over; null otherwise (`sessionRun`). */
  run: SessionRun | null;
  statusRank: number;
}

/** Whether the host's report is about now; what an offline host, or a share whose owner is away, last said is not. */
export function hostLive(host: HostView): boolean {
  return host.enabled && host.online && host.connected && !ownerOffline(host);
}

/** One row per host/backend/identity, including sessions with no dashboard pane. */
export function managedSessions(hosts: readonly HostView[], search = "", status: SessionStatusFilter = "", now = Date.now()): ManagedSession[] {
  const query = search.trim().toLocaleLowerCase();
  return hosts.flatMap(host => (host.sessions ?? []).map(session => {
    const backend = session.backend ?? "tmux";
    const key = `${host.id}:${backend}:${session.sessionId ?? session.tmuxId ?? session.name}`;
    const online = hostLive(host);
    // An offline host's sessions are its last report; what they were doing then is not news.
    const activity = online ? describeActivity(session.activity, hostNow(host.reportedAt, now)) : null;
    return {
      key, hostId: host.id, hostName: host.label, name: session.name, backend,
      icon: sessionIconKey(session, online), identity: hostIdentity(host),
      attached: session.attached ?? 0,
      online,
      slot: { id: key, hostId: host.id, kind: "attach" as const, session: session.name, backend, ...(session.sessionId ? { sessionId: session.sessionId } : {}), ...(session.tmuxId ? { tmuxId: session.tmuxId } : {}) },
      activity,
      resting: online && atRest(session.activity),
      run: online ? sessionRun(session.automation?.lease) : null,
      statusRank: activity ? STATUS_RANK[activity.tone] : UNREPORTED_RANK,
    };
  }))
    .filter(row => !query || `${row.hostName} ${row.name}`.toLocaleLowerCase().includes(query))
    .filter(row => !status || row.activity?.tone === status);
}
