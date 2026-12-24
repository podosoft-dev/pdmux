/**
 * Sessions ended from this screen that a host's last report may still list.
 *
 * The server answers the host list from the last heartbeat, so a read made right after a session
 * is ended still names it, and a report that was being collected at that moment arrives later and
 * names it too. The row is left out until a read no longer lists the session, or until the hold
 * runs out: a session that did not end after all then shows again.
 */
import type { TerminalSlot } from "@pdmux/core";
import type { HostView } from "./types";

/** How long an ended session stays out of the list while its host still reports it. */
export const ENDED_SESSION_HOLD_MS = 30_000;

type ListedByHost = HostView["sessions"][number];

interface Ended {
  hostId: string;
  backend: "native" | "tmux";
  /** `sessionId` of a native session, `tmuxId` of a tmux one. */
  id: string;
  name: string;
  createdAt?: number;
  until: number;
}

/**
 * ⚠ A TMUX ID IS NOT ONE SESSION. A server that ended with its last session numbers from `$0`
 * again, so a new session can have the id and the name of the ended one. Its creation time tells
 * them apart; an agent that does not report one is matched by id and name together.
 */
function isEnded(ended: Ended, hostId: string, session: ListedByHost): boolean {
  if (hostId !== ended.hostId || (session.backend ?? "tmux") !== ended.backend) return false;
  if (ended.backend === "native") return session.sessionId === ended.id;
  if (session.tmuxId !== ended.id) return false;
  if (ended.createdAt !== undefined && session.createdAt !== undefined) return session.createdAt === ended.createdAt;
  return session.name === ended.name;
}

export class EndedSessions {
  private held: Ended[] = [];

  /** Holds the session `slot` names, as `hosts` lists it, and answers `hosts` without it. */
  add(slot: TerminalSlot, hosts: HostView[], now: number): HostView[] {
    const backend = slot.backend ?? "tmux";
    const id = backend === "native" ? slot.sessionId : slot.tmuxId;
    if (!id) return hosts;
    const listed = hosts
      .find((host) => host.id === slot.hostId)
      ?.sessions?.find((one) => (one.backend ?? "tmux") === backend && (backend === "native" ? one.sessionId : one.tmuxId) === id);
    this.held.push({
      hostId: slot.hostId,
      backend,
      id,
      name: listed?.name ?? slot.session ?? "",
      ...(listed?.createdAt === undefined ? {} : { createdAt: listed.createdAt }),
      until: now + ENDED_SESSION_HOLD_MS,
    });
    return this.without(hosts);
  }

  /** A host read: forgets what it no longer lists and what ran out, and leaves the rest out of it. */
  apply(hosts: HostView[], now: number): HostView[] {
    this.held = this.held.filter(
      (ended) => now < ended.until && hosts.some((host) => host.sessions?.some((one) => isEnded(ended, host.id, one))),
    );
    return this.without(hosts);
  }

  private without(hosts: HostView[]): HostView[] {
    if (this.held.length === 0) return hosts;
    return hosts.map((host) => {
      const sessions = host.sessions?.filter((one) => !this.held.some((ended) => isEnded(ended, host.id, one)));
      return !sessions || sessions.length === host.sessions.length ? host : { ...host, sessions };
    });
  }
}
