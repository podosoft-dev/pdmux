import type { NotifySeverity, PdmuxNotifyEvent } from "@pdmux/core";
import type { PersonalTarget } from "./pdmux-notices";

/**
 * What a notice is about, for the workflows that start on it (`trigger.event`).
 *
 * ⚠ NAMES AND STATES ONLY, like the message — this is what `{{ trigger.event.* }}` reads,
 * and a run can send it on (a prompt, a request body). It is never sent to the notifier;
 * the notice's text says the same thing for people.
 *
 * Kept apart from the senders so a notice's wording can change without touching this.
 */
export interface NoticeSubject {
  /** The fleet the event belongs to: only that fleet's workflows hear it. */
  organizationId: string;
  host?: { id: string; label: string };
  /** The session, and the AI program in it when the agent recognised one (its profile id). */
  session?: { name: string; program?: string };
  usage?: { provider: string; account?: string; window: string; usedPct: number; resetsAt?: string };
  /** When a host that went offline last reported. */
  lastSeenAt?: string;
  /** The run an event is about, for `workflow.*` events. */
  workflow?: { id: string; name: string; runId: string; code?: string };
  /** How many event-started runs led to this one; the engine stops a chain at its limit. */
  depth?: number;
}

/** A notice as an observer sees it: its event, the severity it was sent with, its key and subject. */
export interface ObservedNotice {
  event: PdmuxNotifyEvent;
  severity: NotifySeverity;
  dedupeKey: string | null;
  subject: NoticeSubject;
}

export type NoticeObserver = (notice: ObservedNotice) => void;

interface SubjectHost {
  id: string;
  label: string;
  /** Absent: the notice is not offered to workflows. */
  organizationId?: string;
}

/** A session event's subject (spread into the notice), when the host's fleet is known. */
export function sessionSubject(host: SubjectHost, session: { name: string; activity?: { profile?: string | null; program?: string | null } | null }): { subject?: NoticeSubject } {
  if (!host.organizationId) return {};
  const program = session.activity?.profile ?? session.activity?.program;
  return { subject: { organizationId: host.organizationId, host: { id: host.id, label: host.label }, session: { name: session.name, ...(program ? { program } : {}) } } };
}

/** A usage event's subject (spread into the notice), when the host's fleet is known. */
export function usageSubject(
  host: SubjectHost,
  usage: { provider: string; account?: string | null; window: string; usedPct: number; resetsAt: number | null },
): { subject?: NoticeSubject } {
  if (!host.organizationId) return {};
  return {
    subject: {
      organizationId: host.organizationId,
      host: { id: host.id, label: host.label },
      usage: {
        provider: usage.provider,
        ...(usage.account ? { account: usage.account } : {}),
        window: usage.window,
        usedPct: Math.round(usage.usedPct),
        ...(usage.resetsAt !== null ? { resetsAt: new Date(usage.resetsAt).toISOString() } : {}),
      },
    },
  };
}

/** Who a session's notice is for in the personal feed; none when the host's fleet is not known. */
export function sessionTarget(host: SubjectHost, session: { name: string; sessionId?: string; tmuxId?: string; activity?: { profile?: string | null; program?: string | null } | null }): { personal?: PersonalTarget } {
  if (!host.organizationId) return {};
  const program = session.activity?.profile ?? session.activity?.program;
  return {
    personal: {
      organizationId: host.organizationId,
      hostId: host.id,
      hostName: host.label,
      session: { key: session.sessionId ?? session.tmuxId ?? session.name, name: session.name, ...(program ? { program } : {}) },
    },
  };
}
