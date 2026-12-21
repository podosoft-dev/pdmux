import { sessionNodeOf, type WorkflowDefinition } from "@pdmux/core";

import type { MuxSession } from "@pdmux/protocol";

import type { InterventionBasis } from "../automation/intervention";
import { anotherSession, creationTime } from "../automation/same-session";
import { sessionKeyOf, type LeaseView } from "../automation/session-dispatch.service";
import type { WorkflowRun, WorkflowRunChange, WorkflowStep } from "./workflow.entity";

/** A session a run's `session.pick` took. */
export interface PickedSession {
  /** The `session.pick` that took the session. */
  nodeId: string;
  /** Its pass in its repeat group; absent outside one. */
  pass?: number;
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

/** The leases the run's own steps gave back: each `lease.release` says which, and which more where it gave back those of several passes. */
export function releasedLeases(steps: readonly WorkflowStep[]): Set<unknown> {
  return new Set(steps.filter((step) => step.nodeType === "lease.release" && step.status === "succeeded")
    .flatMap(({ output }) => [output?.leaseId, ...(Array.isArray(output?.leaseIds) ? (output.leaseIds as unknown[]) : [])]));
}

export function heldPicks(steps: readonly WorkflowStep[]): HeldPick[] {
  const released = releasedLeases(steps);
  return steps.filter((step): step is HeldPick =>
    step.nodeType === "session.pick" && step.status === "succeeded" && typeof step.output?.leaseId === "string" && typeof step.output.hostId === "string" &&
    typeof step.output.sessionKey === "string" && !released.has(step.output.leaseId));
}

const passOf = (pick: Pick<WorkflowStep, "pass">): { pass?: number } => (pick.pass > 0 ? { pass: pick.pass } : {});

/**
 * The row of the node `nodeId` that `step` reads, when that must be one that `fits`: of the same pass for a step beside it in its
 * repeat group, and then also the one that decides when it does not fit. Where the pass went round the node, so that it has no row, and for a step
 * outside the group, the last pass's that fits.
 */
export function passRowOf(definition: Pick<WorkflowDefinition, "nodes">, rows: readonly WorkflowStep[], nodeId: string, step: Pick<WorkflowStep, "nodeId" | "pass">, fits: (row: WorkflowStep) => boolean): WorkflowStep | null {
  const groupOf = (id: string): string | undefined => definition.nodes.find((node) => node.id === id)?.group;
  const own = rows.filter((row) => row.nodeId === nodeId);
  const group = groupOf(nodeId);
  const beside = group !== undefined && groupOf(step.nodeId) === group;
  const same = beside ? own.find((row) => row.pass === step.pass) : undefined;
  if (same) return fits(same) ? same : null;
  return own.filter((row) => fits(row) && (!beside || row.pass < step.pass)).reduce<WorkflowStep | null>((last, row) => (last === null || row.pass > last.pass ? row : last), null);
}

/**
 * The row of the pick `pickId` whose session `step` works in, or null when there is none.
 *
 * ⚠ A STEP IN A REPEAT GROUP WORKS IN ITS OWN PASS'S SESSION. Each pass of a pick in the group is a row of its own, and each may have
 * taken another session, on another host. So for a step beside its pick the pick of the same pass decides, also when it failed or was
 * passed over: the session of an earlier pass is not used in its place. Where the pass went round the pick, so that it has no row, the step
 * goes on in the session that was picked last, as does a step outside the group and a clean-up.
 */
export function pickRowOf(definition: Pick<WorkflowDefinition, "nodes">, rows: readonly WorkflowStep[], pickId: string, step: Pick<WorkflowStep, "nodeId" | "pass">): WorkflowStep | null {
  return passRowOf(definition, rows, pickId, step, (row) => row.status === "succeeded");
}

/**
 * The leases of the pick `pickId` that the `lease.release` step `step` gives back, the one it works with first (`pickRowOf`). Beside the
 * pick in its group that is its own pass's. ⚠ OUTSIDE THE GROUP IT IS EVERY PASS'S: each may have taken a session, and no other
 * step can give the earlier ones back, so they stayed taken until the run ended.
 */
export function leasesToRelease(definition: Pick<WorkflowDefinition, "nodes">, rows: readonly WorkflowStep[], pickId: string, step: Pick<WorkflowStep, "nodeId" | "pass">): string[] {
  const own = pickRowOf(definition, rows, pickId, step)?.output?.leaseId;
  if (typeof own !== "string") return [];
  const groupOf = (id: string): string | undefined => definition.nodes.find((node) => node.id === id)?.group;
  if (groupOf(pickId) === undefined || groupOf(pickId) === groupOf(step.nodeId)) return [own];
  const others = heldPicks(rows).filter((pick) => pick.nodeId === pickId && pick.output.leaseId !== own).sort((a, b) => b.pass - a.pass);
  return [own, ...others.map((pick) => pick.output.leaseId)];
}

/**
 * Whether the step `step` of the run worked in another session than `held` is, by when the sessions were made: the picks of two
 * passes, or two picks, can have taken two sessions with one key (`anotherSession`). `rows`: the picks of the run.
 */
export function workedInAnother(definition: Pick<WorkflowDefinition, "nodes" | "edges">, rows: readonly WorkflowStep[], step: Pick<WorkflowStep, "nodeId" | "pass">, held: { sessionCreatedAt: number | null }): boolean {
  const node = definition.nodes.find(({ id }) => id === step.nodeId);
  const pickId = node ? sessionNodeOf(definition, node) : null;
  const madeAt = pickId ? pickRowOf(definition, rows, pickId, step)?.output?.sessionCreatedAt : null;
  return typeof madeAt === "number" && anotherSession(madeAt, held.sessionCreatedAt);
}

/** The last pass's of `picks` that took a session. */
export function lastPick(picks: readonly WorkflowStep[]): WorkflowStep | null {
  return picks.filter((row) => row.status === "succeeded").reduce<WorkflowStep | null>((last, row) => (last === null || row.pass > last.pass ? row : last), null);
}

export function pickedSession(pick: HeldPick): PickedSession {
  const { hostId, hostLabel, backend, sessionKey, sessionName } = pick.output;
  return {
    nodeId: pick.nodeId, ...passOf(pick), hostId, hostLabel: textOf(hostLabel), backend: backend === "native" ? "native" : "tmux", sessionKey, sessionName: textOf(sessionName),
  };
}

/**
 * The session a run holds, as its host's last report has it; undefined when the host lists it no more.
 *
 * ⚠ NEVER BY ITS KEY ALONE. A new tmux server gives the same numbers to new sessions, and a native session comes back after a
 * restart of its machine with a new shell: another creation time is another session (`anotherSession`), whose state, questions
 * and typing are not this run's. Where either time is not known, as of an agent that reports none, the key decides.
 *
 * Not for a session a run takes back (`sameSession`): there a time that is missing proves nothing.
 */
export function heldNow(view: { sessions?: readonly MuxSession[] }, held: Pick<PickedSession, "backend" | "sessionKey"> & { sessionCreatedAt: number | null }): MuxSession | undefined {
  const found = view.sessions?.find((candidate) => sessionKeyOf(candidate, held.backend) === held.sessionKey);
  return found && !anotherSession(held.sessionCreatedAt, creationTime(found)) ? found : undefined;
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
    ...passOf(pick),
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
 * The latest typing, in milliseconds, into the session of the pick `pick` that a person let this run go on after. What a person
 * let pass in another pass's session is not counted; a record from before passes were named counts for each.
 *
 * ⚠ ONLY A PERSON'S WORD COUNTS. The engine clears a lease's mark by itself when a wait takes `intervened`, and that
 * must not keep a later wait off the same branch; so this reads the run's record of what people did, never the lease.
 */
export function acknowledgedUpTo(changes: readonly WorkflowRunChange[] | null | undefined, pick: Pick<WorkflowStep, "nodeId" | "pass">): number | null {
  const times = (changes ?? [])
    // An `acknowledge` names one session; a retry or a skip of a failed run the ones a person typed into.
    .flatMap((change) => [...(change.action === "acknowledge" && change.nodeId && change.seen ? [{ nodeId: change.nodeId, seen: change.seen, pass: change.pass }] : []), ...(change.typed ?? [])])
    .flatMap((read) => (read.nodeId === pick.nodeId && (read.pass === undefined || read.pass === pick.pass) && Number.isFinite(Date.parse(read.seen)) ? [Date.parse(read.seen)] : []));
  return times.length > 0 ? Math.max(...times) : null;
}
