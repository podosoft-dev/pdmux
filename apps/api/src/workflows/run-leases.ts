import type { InterventionBasis } from "../automation/intervention";
import type { LeaseView } from "../automation/session-dispatch.service";
import type { WorkflowRun, WorkflowRunChange, WorkflowStep } from "./workflow.entity";

/** A session a run's `session.pick` took. */
export interface PickedSession {
  /** The `session.pick` that took the session. */
  nodeId: string;
  hostId: string;
  hostLabel: string | null;
  backend: "native" | "tmux";
  sessionKey: string;
  sessionName: string | null;
}

/**
 * A session a run holds in which a person typed: the run types nothing more into it until a person lets it
 * (`WorkflowEngine.acknowledgeLease`). What the typing was and when, as the agent reported it; never the text.
 */
export interface StoppedLease extends PickedSession {
  leaseId: string;
  intervenedAt: string;
  intervenedBy: InterventionBasis | null;
}

/** A session an ended run held in which a person typed after the run took it, as its host reports it; never the text. */
export interface TypedSinceEnd extends PickedSession {
  typedAt: string;
  typedBy: InterventionBasis | null;
}

/** The typing that a person read before they went on from the run: `TypedSinceEnd.typedAt` of the pick `nodeId`. */
export interface SeenTyping {
  nodeId: string;
  seen: string;
}

/** A pick whose session the run had when it stopped: one it let go of itself (`lease.release`) is not among them. */
export type HeldPick = WorkflowStep & { output: Record<string, unknown> & { leaseId: string; hostId: string; sessionKey: string } };

export function heldPicks(steps: readonly WorkflowStep[]): HeldPick[] {
  const released = new Set(steps.filter((step) => step.nodeType === "lease.release" && step.status === "succeeded").map((step) => step.output?.leaseId));
  return steps.filter((step): step is HeldPick =>
    step.nodeType === "session.pick" && step.status === "succeeded" && typeof step.output?.leaseId === "string" && typeof step.output.hostId === "string" &&
    typeof step.output.sessionKey === "string" && !released.has(step.output.leaseId));
}

export function pickedSession(pick: HeldPick): PickedSession {
  const { hostId, hostLabel, backend, sessionKey, sessionName } = pick.output;
  return {
    nodeId: pick.nodeId, hostId, hostLabel: textOf(hostLabel), backend: backend === "native" ? "native" : "tmux", sessionKey, sessionName: textOf(sessionName),
  };
}

/** When the run took the session of `pick`, in milliseconds. A step carried over kept its old times: that session was taken when the new run was made. */
export function takenAt(run: Pick<WorkflowRun, "createdAt">, pick: Pick<WorkflowStep, "carriedFromRunId" | "createdAt" | "finishedAt">): number {
  return (pick.carriedFromRunId ? run.createdAt : (pick.finishedAt ?? pick.createdAt)).getTime();
}

const textOf = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * The typing a person has not read. ⚠ EXACTLY WHAT THEY READ, NOT "UP TO": a time still to come would pass whatever is
 * typed until then, and the server cannot know what their page showed.
 */
export function unseenTyping(typed: readonly TypedSinceEnd[], seen: readonly SeenTyping[]): TypedSinceEnd[] {
  return typed.filter((one) => !seen.some((read) => read.nodeId === one.nodeId && Date.parse(read.seen) === Date.parse(one.typedAt)));
}

/**
 * The pick of this run that holds `lease`. Null for a lease no finished pick of the run names: a lease's id alone
 * proves nothing, so a caller that names another run's finds nothing here.
 */
export function pickOfLease(steps: readonly WorkflowStep[], leaseId: string): WorkflowStep | null {
  return steps.find((step) => step.nodeType === "session.pick" && step.status === "succeeded" && step.output?.leaseId === leaseId) ?? null;
}

/** A run's lease as its page shows it while a person's typing stands; null while it takes the run's input. */
export function stoppedLease(pick: WorkflowStep, lease: LeaseView): StoppedLease | null {
  if (!lease.intervenedAt) return null;
  return {
    leaseId: lease.leaseId,
    nodeId: pick.nodeId,
    hostId: lease.hostId,
    hostLabel: textOf(pick.output?.hostLabel),
    backend: lease.backend,
    sessionKey: lease.sessionKey,
    sessionName: textOf(pick.output?.sessionName),
    intervenedAt: lease.intervenedAt,
    intervenedBy: lease.intervenedBy,
  };
}

/** The stopped sessions of a run, in the order its picks took them. */
export function stoppedLeases(steps: readonly WorkflowStep[], leases: readonly LeaseView[]): StoppedLease[] {
  return steps.flatMap((step) => {
    const lease = leases.find((candidate) => pickOfLease([step], candidate.leaseId) !== null);
    return (lease && stoppedLease(step, lease)) ?? [];
  });
}

/**
 * The latest typing, in milliseconds, into the session of the pick `nodeId` that a person let this run go on after.
 *
 * ⚠ ONLY A PERSON'S WORD COUNTS. The engine clears a lease's mark by itself when a wait takes `intervened`, and that
 * must not keep a later wait off the same branch; so this reads the run's record of what people did, never the lease.
 */
export function acknowledgedUpTo(changes: readonly WorkflowRunChange[] | null | undefined, nodeId: string): number | null {
  const times = (changes ?? [])
    // An `acknowledge` names one session; a retry or a skip of a failed run the ones a person typed into.
    .flatMap((change) => [...(change.action === "acknowledge" && change.nodeId && change.seen ? [{ nodeId: change.nodeId, seen: change.seen }] : []), ...(change.typed ?? [])])
    .flatMap((read) => (read.nodeId === nodeId && Number.isFinite(Date.parse(read.seen)) ? [Date.parse(read.seen)] : []));
  return times.length > 0 ? Math.max(...times) : null;
}
