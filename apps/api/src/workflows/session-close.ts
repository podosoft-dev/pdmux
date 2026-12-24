import type { MuxSession } from "@pdmux/protocol";
import { In, IsNull, Like, Not, Raw, type FindOperator, type Repository } from "typeorm";

import type { AuditEntry } from "../audit/audit-events";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { leaseResource, type AutomationSlots } from "../automation/automation-slots";
import { endedUnlessListed, type ListedSessions } from "../automation/listed-sessions";
import { readOpenedResource, type OpenedSession } from "../automation/opened-session";
import { anotherSession, creationTime } from "../automation/same-session";
import type { DispatchVia, SessionDispatchService } from "../automation/session-dispatch.service";
import { typedIn } from "../automation/session-pool";
import { AppException } from "../common/app-exception";
import type { HostView } from "../hosts/host-view";
import type { HostSession } from "../terminal/session-renames";
import { releasedLeases } from "./run-leases";
import { OPEN_SETTLE_MS, keepOpened, noteOpened, openedKeptLately, ownerOf, rememberOpened, type Opening, type RunSessions } from "./session-open";
import type { WorkflowRun, WorkflowRunStatus, WorkflowStep } from "./workflow.entity";

/**
 * What becomes of the sessions runs opened themselves (`session-open.ts`), once the run is over or gave one up.
 *
 * ⚠ ONLY WHAT HAS A ROW, and only `SessionOpener` and the end of the run that opened it write one: no other session can be
 * ended from here.
 *
 * ⚠ IN DOUBT IT STAYS. A session a person typed in, has open or was handed is theirs, and where the host does not say whether
 * one did, nothing is ended. What is asked is a report from after the session was held, so nothing else types in between, and the host
 * looks once more as it ends the session (`SESSION_TYPED`): a person needs no hold to type.
 *
 * ⚠ A SESSION THAT IS LEFT BECAUSE A PROGRAM IS IN IT (`in-use`) IS STILL THE WORKFLOW'S. Its row stays and takes one of the workflow's
 * places on the host (`fullPickHosts`), and it is looked at again until it is gone, an empty shell, or a person's. So is one that was
 * ended, until a report no longer has it: a host takes some seconds to stop it, and one opened meanwhile would be one too many.
 *
 * ⚠ AND NOT FOR EVER: on a machine nobody looks at, sessions left like this would keep the workflow waiting for good. One that a failed or
 * cancelled run left, that no step ever took, or that a run gave back with a program in it is ended, with what runs in it,
 * `closeLeftAfterHours` after the end of the last of those runs, by the same looks as any other: not once a person used it, not while
 * somebody looks at it, and not while its host does not say.
 */

/** Why a session is left: for good, but for `in-use`. */
type KeptWhy = "handed-over" | "typed" | "watched" | "held" | "switched-off" | "in-use" | "another" | "no-authority";
type Verdict =
  | { act: "gone" | "later" }
  /** `late`: it was left for as long as it may be. */
  | { act: "end"; late?: true }
  /** `endsAt`: when it is ended if nobody takes it over, in ms. */
  | { act: "keep"; why: KeptWhy; endsAt?: number };

/** What a run's end says of its session: `released`, the run gave it back itself before it ended. */
interface Ended {
  /** Null for a session no step of the run took. */
  status: WorkflowRunStatus | null;
  released: boolean;
}

/** Who holds the session as it is looked at. */
interface Hold {
  /** The lease that is this look's own. */
  own: string | null;
  /** Another one, but the run's, or that of a look at its end that was cut off: it runs out by itself. */
  ours: boolean;
}

/** What `sessionEnd` says of a session that is not there any more. */
export const CLOSED_ENDS: ReadonlySet<unknown> = new Set(["ended", "ended-late", "gone"]);

/** `sessionEnd` of a session a person typed in or had pdmux type in. */
const TYPED_END = "kept: typed";

/**
 * The output of a pick whose session a run takes again: what became of it at an earlier end is over. ⚠ BUT FOR ONE THAT A PERSON WORKED
 * IN: it stays theirs whatever comes of the run now, and an agent that started again since no longer says that they typed.
 */
export function withoutEnd<T extends Record<string, unknown>>(before: T): T {
  const { sessionEnd, sessionEndsAt: _endsAt, ...rest } = before;
  // By its name, for the list of what the engine writes there (`engine-output-keys.ts`).
  const output = sessionEnd === TYPED_END ? { ...rest, sessionTyped: true } : rest;
  return output as unknown as T;
}

/** A host with its last report. */
export interface ReportedHost {
  lastHeartbeat?: ListedSessions | null;
}

/** Whether the host's last report says that it has no native session like this (any more). ⚠ NOT NAMED IS NOT ENOUGH (`endedUnlessListed`). */
export function noLongerThere(host: ReportedHost | null, like: (session: MuxSession) => boolean): boolean {
  const report = host?.lastHeartbeat;
  return !!report && endedUnlessListed(report, "native") && !(report.sessions ?? []).some((session) => session.backend === "native" && like(session));
}

/** For the id of a run: not one with an opened session that is still remembered. Its row counts by its run, so the run is kept as long. */
export const noOpenedSession = (): FindOperator<string> =>
  Raw((id) => `NOT EXISTS (SELECT 1 FROM "automation_slots" "opened" WHERE "opened"."runId" = ${id} AND "opened"."kind" = 'flow' AND "opened"."resource" LIKE 'opened:%')`);

const later: Verdict = { act: "later" };
const keep = (why: KeptWhy): Verdict => ({ act: "keep", why });
/** Left with a program in it, which nobody took over. */
const stillOurs = (verdict: Verdict): boolean => verdict.act === "keep" && verdict.why === "in-use";

/** What to do with `session`, as its host's report has it. */
export function verdictOn(session: HostSession, { status, released }: Ended, hold: Hold = { own: null, ours: false }): Verdict {
  if (status === "handed-over") return keep("handed-over");
  if (typedIn(session)) return keep("typed");
  const { activity, automation } = session;
  // ⚠ LOOKING IS NOT TAKING OVER: one that stays anyway for the program in it is still the workflow's while somebody looks at it.
  const staysAnyway = activity !== undefined && activity.state !== "shell" && (status !== "succeeded" || released);
  if (session.attached > 0 && !staysAnyway) return keep("watched");
  // ⚠ NO WORD OF TYPING IS NOT "NOBODY TYPED". The engine that says when a program last wrote says when a person last typed, too.
  if (!activity || activity.lastOutputAt === undefined || session.createdAt === undefined || !automation) return later;
  // One nobody took is held only by a pick that was cut off as it took it.
  if (automation.lease && automation.lease.leaseId !== hold.own) return status === null || hold.ours ? later : keep("held");
  if (!automation.enabled) return automation.enabledFrom === "session" ? keep("switched-off") : later;
  if (automation.pending) return later;
  if (activity.state === "shell") return { act: "end" };
  if (status === null) return keep("in-use");
  return status === "succeeded" && !released ? { act: "end" } : keep("in-use");
}

export interface CloserDeps {
  sessions: RunSessions;
  slots: AutomationSlots;
  runs: Repository<WorkflowRun>;
  steps: Repository<WorkflowStep>;
  dispatch: Pick<SessionDispatchService, "lease" | "releaseLease"> & Partial<Pick<SessionDispatchService, "personAnsweredSince" | "inputSince">>;
  hosts: { getView(organizationId: string, id: string): Promise<HostView>; heartbeatReceivedAt(hostId: string): number | null; getById(id: string): Promise<ReportedHost | null> };
  /** `closeLeftAfterHours` of the pick `nodeId`, as the run's own definition has it. */
  closeLeftHours(run: WorkflowRun, nodeId: string): Promise<number>;
  /** Whether the run's owner may still act in its scope. */
  mayAct(run: WorkflowRun): Promise<boolean>;
  audit(entry: AuditEntry): void;
  now(): number;
}

const ENDED: readonly WorkflowRunStatus[] = ["succeeded", "failed", "cancelled", "handed-over"];
/** The ways by which pdmux types for somebody other than a run. */
const BY_PEOPLE: readonly DispatchVia[] = ["web", "mcp", "note"];
const ACTIVE: readonly string[] = ["queued", "running", "waiting"];
const HOLD_MS = 60_000;
/** Whose the hold of a look at a run's session is: a server that finds it after a restart knows it from anybody else's. */
const closing = (runId: string): string => `closing:${runId}`;
/** How many rows one sweep looks at. */
const SLICE = 100;

/** The picks of a run that hold a session the run opened itself. ⚠ NOT ONE CARRIED OVER from the run it continues: that run opened it. */
export const openedPicks = (steps: readonly WorkflowStep[]): WorkflowStep[] =>
  steps.filter((step) => step.nodeType === "session.pick" && step.status === "succeeded" && step.output?.opened === true && !step.carriedFromRunId);

export class SessionCloser {
  private after = "";
  /** What each session's end was last refused with, by its row: a host that goes on refusing is said once, not every minute. */
  private readonly refused = new Map<string, string>();

  constructor(private readonly deps: CloserDeps) {}

  private get rows(): Repository<AutomationSlot> {
    return this.deps.steps.manager.getRepository(AutomationSlot);
  }

  /**
   * The run is over. Whether it has sessions to look at; each has a row again, also one that was left at an earlier end of a run
   * that was tried again since.
   */
  async ended(run: WorkflowRun, steps: readonly WorkflowStep[]): Promise<boolean> {
    const picks = openedPicks(steps);
    for (const { id, output } of picks) {
      const session = { stepId: id, hostId: String(output?.hostId), name: String(output?.sessionName), sessionKey: String(output?.sessionKey) };
      await rememberOpened(this.deps.slots, run, session, this.deps.now());
    }
    return picks.length > 0 || steps.some(({ nodeType, output }) => nodeType === "session.pick" && output?.opening !== undefined);
  }

  /** The runs with sessions still to be looked at, a slice at a time. */
  async due(): Promise<string[]> {
    const found = await this.rows.createQueryBuilder("slot").where("slot.kind = 'flow' AND slot.resource LIKE 'opened:%' AND slot.resource > :after", { after: this.after })
      .orderBy("slot.resource", "ASC").take(SLICE).getMany();
    this.after = found.length < SLICE ? "" : found.at(-1)!.resource;
    return [...new Set(found.flatMap(({ runId }) => (runId ? [runId] : [])))];
  }

  /** Looks at what is left of a run's sessions. What cannot be settled now keeps its row, and the next sweep asks again. */
  async settle(runId: string): Promise<void> {
    for (const row of await this.rows.find({ where: { runId, kind: "flow", resource: Like("opened:%") } })) {
      const named = readOpenedResource(row.resource);
      if (named) await this.settleOne(row, named);
    }
  }

  /**
   * A host reported: the sessions it no longer has give their places back now, before a step that waits for one looks, and not only at the
   * next sweep.
   */
  async reported(organizationId: string, hostId: string): Promise<void> {
    const rows = await this.rows.find({ where: { hostId, kind: "flow", resource: Like("opened:%") } });
    if (rows.length === 0) return;
    const { sessions } = await this.deps.hosts.getView(organizationId, hostId);
    const there = new Set(sessions.map(({ sessionId }) => sessionId));
    for (const row of rows) {
      const named = readOpenedResource(row.resource);
      if (named?.sessionKey && !there.has(named.sessionKey)) await this.settleOne(row, named);
    }
  }

  private async settleOne(row: AutomationSlot, named: OpenedSession): Promise<void> {
    const { name } = named;
    await this.keepRow(row, named);
    const about = await this.about(row, named);
    if (about === "later") return;
    if (about === null || !(await this.deps.hosts.getById(row.hostId))) return this.forget(row);
    const { deleted } = about;
    const { run, step } = about;
    const first = await this.look(row, about);
    if (first.act === "later") return;
    if (deleted && first.act === "keep") return this.forget(row);
    if (first.act !== "end") return this.done(row, about, first);
    if (!(await this.deps.mayAct(run))) return this.done(row, about, keep("no-authority"));
    const session = await this.sessionOf(row, about);
    if (!session?.sessionId) return;
    let leaseId: string | null;
    try {
      // The gate every automated input passes: not while it is off or paused, nor on a host that is away or disabled.
      ({ leaseId } = await this.deps.dispatch.lease(run.organizationId, row.hostId, { backend: "native", sessionKey: session.sessionId }, { id: closing(run.id), name: run.ownerName, via: "flow" }, HOLD_MS));
    } catch {
      return;
    }
    try {
      if (!(await this.deps.sessions.report(row.hostId))) return;
      // A person may have tried the run again meanwhile, which takes its sessions back.
      const again = await this.about(row, named);
      if (again === null || again === "later") return;
      const verdict = await this.look(row, again, leaseId);
      if (verdict.act === "later") return;
      if (verdict.act === "end") {
        try {
          await this.deps.sessions.end(ownerOf(run), row.hostId, session.sessionId);
          // ⚠ HELD UNTIL THE HOLD RUNS OUT: a shell takes the host two seconds to stop, and nobody else may pick it meanwhile.
          leaseId = null;
          this.audit(run, row, step, name, session.sessionId, null, verdict.late);
        } catch (error: unknown) {
          const code = codeOf(error);
          // Typed in since the report this went by: it is that person's, as if the report had said so.
          if (code === "SESSION_TYPED") return await this.done(row, about, keep("typed"));
          if (this.refused.get(row.id) !== code) this.audit(run, row, step, name, session.sessionId, code, verdict.late);
          this.refused.set(row.id, code);
          // The owner may not end it, or not see the host any more: asking again changes nothing.
          if (error instanceof AppException && [403, 404].includes(error.statusCode)) await this.done(row, about, keep("no-authority"));
          return;
        }
      }
      await this.done(row, about, verdict);
    } finally {
      if (leaseId !== null) await this.deps.dispatch.releaseLease(run.organizationId, leaseId).catch(() => undefined);
    }
  }

  /** While its host reports the session, its row does not run out: one that nobody ends counts for as long as it is there. */
  private async keepRow(row: AutomationSlot, { name, sessionKey }: OpenedSession): Promise<void> {
    const now = this.deps.now();
    if (openedKeptLately(row, now)) return;
    const view = await this.deps.hosts.getView(row.organizationId, row.hostId).catch(() => null);
    // A host that is away is shown with its last report, which says nothing of today.
    if (view?.online && view.sessions.some((one) => one.backend === "native" && (sessionKey === null ? one.name === name : one.sessionId === sessionKey))) {
      await keepOpened(this.deps.slots, row, now);
    }
  }

  /** Whose session the row is and how that stands: `later` while the run or its step may still use it, null when nobody can say. */
  private async about(row: AutomationSlot, { stepId, name, sessionKey }: OpenedSession): Promise<About | "later" | null> {
    const step = await this.deps.steps.findOne({ where: { id: stepId } });
    const run = step && (await this.deps.runs.findOne({ where: { id: step.runId } }));
    // ⚠ A WORKFLOW CAN BE DELETED WHILE A HOST IS STILL OPENING FOR A RUN OF IT: the row alone then says whose the session is.
    if (!step && !run && row.runId && row.ownerId && !(await this.deps.runs.existsBy({ id: row.runId }))) return this.ofDeleted(row, row.ownerId, { stepId, name, sessionKey });
    if (!step || !run || row.runId !== run.id) return null;
    const { output } = step;
    const over = ENDED.includes(run.status);
    if (openedPicks([step]).length > 0 && output?.sessionName === name) {
      if (!over) return "later";
      const back = (await this.deps.steps.find({ where: { runId: run.id, nodeType: "lease.release", status: In(["succeeded"]) } })).find((one) => releasedLeases([one]).has(output.leaseId));
      const since = (back?.finishedAt ?? run.finishedAt ?? step.createdAt).getTime();
      return { run, step, name, sessionKey: String(output.sessionKey), createdAt: typeof output.sessionCreatedAt === "number" ? output.sessionCreatedAt : null, since, ended: { status: run.status, released: back !== undefined } };
    }
    // ⚠ A STEP AT WORK MAY HAVE LOOKED ALREADY and be about to take it: while it runs, nobody else touches what it asked for.
    if (!over && ACTIVE.includes(step.status) && (step.status === "running" || (output?.opening as Opening | undefined)?.name === name)) return "later";
    return { run, step, name, sessionKey, createdAt: null, since: row.createdAt.getTime(), ended: { status: null, released: false } };
  }

  /** The session of a run that is not there any more, as one nobody took. */
  private ofDeleted(row: AutomationSlot, ownerId: string, { stepId, name, sessionKey }: OpenedSession): About {
    const { organizationId, createdAt } = row;
    const run = { id: row.runId, organizationId, ownerId, ownerName: "", ownerTier: null, workflowId: null, finishedAt: null } as unknown as WorkflowRun;
    const step = { id: stepId, runId: row.runId, nodeId: null, output: null, createdAt } as unknown as WorkflowStep;
    return { run, step, name, sessionKey, createdAt: null, since: createdAt.getTime(), ended: { status: null, released: false }, deleted: true };
  }

  private async sessionOf(row: AutomationSlot, { run, name, sessionKey }: About): Promise<HostSession | undefined> {
    const { sessions } = await this.deps.hosts.getView(run.organizationId, row.hostId);
    return sessions.find((one) => one.backend === "native" && (sessionKey === null ? one.name === name : one.sessionId === sessionKey));
  }

  private async look(row: AutomationSlot, about: About, own: string | null = null): Promise<Verdict> {
    const { run, step, name, createdAt, ended } = about;
    try {
      const view = await this.deps.hosts.getView(run.organizationId, row.hostId);
      if (!view.online || !view.enabled) return later;
      const session = await this.sessionOf(row, about);
      if (!session?.sessionId) {
        // ⚠ GONE IS SAID BY A REPORT FROM AFTER IT WAS THERE: one that was asked for can turn up late.
        const asked = ended.status === null ? row.createdAt.getTime() + OPEN_SETTLE_MS : (step.finishedAt ?? step.createdAt).getTime();
        const reported = this.deps.hosts.heartbeatReceivedAt(row.hostId);
        if (reported === null || reported <= asked) return later;
        const { sessionKey } = about;
        return noLongerThere(await this.deps.hosts.getById(row.hostId), (one) => (sessionKey === null ? one.name === name : one.sessionId === sessionKey)) ? { act: "gone" } : later;
      }
      if (anotherSession(createdAt, creationTime(session))) return keep("another");
      await noteOpened(this.deps, run, step, row.hostId, name, session.sessionId);
      const lease = session.automation?.lease?.leaseId ?? null;
      const verdict = verdictOn(session, ended, { own, ours: lease !== null && lease !== own && (await this.ours(run, row.hostId, session.sessionId, lease)) });
      if (verdict.act !== "end" && !stillOurs(verdict)) return verdict;
      // An answer a person gave on a page, or one an earlier step saw them give: the agent's own memory of it ends with the agent.
      if (step.output?.sessionTyped === true || (await this.answered(run, row.hostId, session.sessionId, step))) return keep("typed");
      const next = ended.status === null ? [] : await this.carriedOn(run, step);
      const users = await this.usedBy(about, row.hostId, session.sessionId, next);
      if (!Array.isArray(users)) return keep(users);
      if (users.some(({ status }) => status === "handed-over")) return keep("handed-over");
      if (users.some(({ status }) => !ENDED.includes(status))) return later;
      // What a later run left there is not this one's to end.
      const now = users.length > 0 && session.activity?.state !== "shell" ? keep("in-use") : verdict;
      const endsAt = stillOurs(now) && !about.deleted ? await this.leftUntil(about, users) : null;
      if (endsAt === null) return now;
      return this.deps.now() >= endsAt && session.attached === 0 ? { act: "end", late: true } : { act: "keep", why: "in-use", endsAt };
    } catch {
      return later;
    }
  }

  /** Whether `leaseId` is of the workflow's own: of one of its runs, or of a look like this one that was cut off. */
  private async ours(run: WorkflowRun, hostId: string, sessionKey: string, leaseId: string): Promise<boolean> {
    const slot = await this.deps.slots.holder(leaseResource(hostId, "native", sessionKey));
    // Another by now, or none: the next look says.
    if (!slot || slot.holderId !== leaseId || slot.ownerId === closing(run.id)) return true;
    if (!slot.runId) return false;
    return slot.runId === run.id || (await this.deps.runs.findOne({ where: { id: slot.runId } }))?.workflowId === run.workflowId;
  }

  /**
   * When a session that is left with a program in it is ended: so long after the end of the last run that worked in it, however that run
   * ended. Null: never, or not known yet, as while one of them goes on.
   */
  private async leftUntil({ run, step }: About, users: readonly WorkflowRun[]): Promise<number | null> {
    const hours = await this.deps.closeLeftHours(run, step.nodeId);
    const ends = [run, ...users].map(({ finishedAt }) => finishedAt?.getTime() ?? null);
    return hours === 0 || ends.includes(null) ? null : Math.max(...ends.map(Number)) + hours * 3_600_000;
  }

  /** The runs that went on in the session of `pick`, each from the one before it. */
  private async carriedOn(run: WorkflowRun, pick: WorkflowStep): Promise<WorkflowRun[]> {
    const found = new Map<string, WorkflowRun>();
    for (let from = [run.id]; from.length > 0; ) {
      const next = (await this.deps.runs.find({ where: { continuedFromRunId: In(from) } })).filter(({ id }) => !found.has(id));
      const picks = next.length === 0 ? [] : await this.deps.steps.find({ where: { runId: In(next.map(({ id }) => id)), nodeId: pick.nodeId, pass: pick.pass, carriedFromRunId: Not(IsNull()) } });
      const went = next.filter(({ id }) => picks.some((step) => step.runId === id && step.output?.sessionKey === pick.output?.sessionKey));
      for (const one of went) found.set(one.id, one);
      from = went.map(({ id }) => id);
    }
    return [...found.values()];
  }

  /**
   * The workflow's runs that worked in the session after the one that opened it: those that went on from it (`next`), and those that
   * took the session once it had given it back. Or why it is not the workflow's any more: a person or another workflow had pdmux type there.
   *
   * ⚠ A PERSON'S IS LOOKED FOR SINCE THE SESSION WAS TAKEN, not since the run's last end: a run that is tried again ends once more.
   */
  private async usedBy({ run, step, since }: About, hostId: string, sessionKey: string, next: readonly WorkflowRun[]): Promise<WorkflowRun[] | "typed" | "held"> {
    const typed = (from: number, via: readonly DispatchVia[]) => this.deps.dispatch.inputSince?.(run.organizationId, hostId, { backend: "native", sessionKey }, from, via) ?? [];
    if ((await typed(step.createdAt.getTime(), BY_PEOPLE)).length > 0) return "typed";
    const sent = await typed(since, ["flow"]);
    if (sent.length === 0) return [...next];
    const steps = await this.deps.steps.find({ where: { dispatchId: In(sent.map(({ id }) => id)) }, select: { id: true, runId: true, dispatchId: true } });
    const known = new Set([run.id, ...next.map(({ id }) => id)]);
    const others = [...new Set(steps.map(({ runId }) => runId))].filter((id) => !known.has(id));
    const runs = others.length === 0 ? [] : await this.deps.runs.find({ where: { id: In(others) } });
    if (runs.some(({ workflowId }) => workflowId !== run.workflowId)) return "held";
    const users = [...next, ...runs];
    // A step that was tried again no longer names what it sent before. The run's own were all sent before it was done.
    return users.length === 0 && sent.some(({ id }) => !steps.some(({ dispatchId }) => dispatchId === id)) ? "held" : users;
  }

  private async answered(run: WorkflowRun, hostId: string, sessionKey: string, step: WorkflowStep): Promise<boolean> {
    if ((await this.deps.dispatch.personAnsweredSince?.(run.organizationId, hostId, { backend: "native", sessionKey }, step.createdAt.getTime())) ?? null) return true;
    return (await this.deps.steps.find({ where: { runId: run.id }, select: { id: true, output: true } })).some(({ output }) => output?.humanAnswerAt !== undefined);
  }

  private async done(row: AutomationSlot, { step: { id, output }, ended }: About, verdict: Verdict): Promise<void> {
    if (ended.status !== null) {
      const sessionEnd = verdict.act === "keep" ? `kept: ${verdict.why}` : verdict.act === "end" ? (verdict.late ? "ended-late" : "ended") : "gone";
      // Undefined is not stored: only a session that is left for now has a time.
      const sessionEndsAt = verdict.act === "keep" && verdict.endsAt !== undefined ? new Date(verdict.endsAt).toISOString() : undefined;
      // ⚠ READ AGAIN: a run that a person tried again meanwhile has another lease there.
      const now = (await this.deps.steps.findOne({ where: { id } }))?.output;
      // One that this ended is gone in the end, and was not gone already.
      const known = (now?.sessionEnd === sessionEnd && now.sessionEndsAt === sessionEndsAt) || (verdict.act === "gone" && CLOSED_ENDS.has(now?.sessionEnd));
      if (now?.leaseId === output?.leaseId && !known) await this.deps.steps.update({ id, status: "succeeded" }, { output: { ...withoutEnd(now ?? {}), sessionEnd, sessionEndsAt } as never });
    }
    if (verdict.act === "end") this.refused.delete(row.id);
    else if (!stillOurs(verdict)) await this.forget(row);
  }

  private async forget(row: AutomationSlot): Promise<void> {
    this.refused.delete(row.id);
    await this.deps.slots.releaseClaim(row.id);
  }

  private audit(run: WorkflowRun, row: AutomationSlot, step: WorkflowStep, name: string, sessionKey: string, code: string | null, late?: true): void {
    this.deps.audit({
      action: "workflow.session.ended", actorId: run.ownerId, actorName: run.ownerName || null, targetType: "host", targetId: row.hostId,
      metadata: { runId: run.id, workflowId: run.workflowId, nodeId: step.nodeId, backend: "native", name, sessionKey, code, ...(late ? { reason: "left-too-long" } : {}) },
    });
  }
}

interface About {
  run: WorkflowRun;
  step: WorkflowStep;
  name: string;
  sessionKey: string | null;
  createdAt: number | null;
  /** Its run is gone with its workflow: it is ended if nobody used it, and forgotten otherwise. */
  deleted?: true;
  /** When the run was done with it, in ms. */
  since: number;
  ended: Ended;
}

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "END_FAILED";
};
