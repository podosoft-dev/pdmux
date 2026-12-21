import { randomUUID } from "node:crypto";

import type { AgentJobStart, AgentJobState, ExecResult } from "@pdmux/protocol";
import { In, IsNull, type EntityManager, type Repository } from "typeorm";
import type { QueryDeepPartialEntity } from "typeorm/query-builder/QueryPartialEntity.js";

import type { AuditEntry } from "../audit/audit-events";
import type { AutomationSlots } from "../automation/automation-slots";
import type { AgentJobsService } from "../agents/agent-jobs.service";
import type { LiveOutputs } from "../agents/live-output";
import { ProductLogger } from "../logging/product-logger";
import { AGENT_RUN_GRACE_MS, AGENT_RUN_REMEMBERED_MS, AGENT_RUN_STOP_WAIT_MS, HELD_BY_FULL, HOST_JOB_CAPACITY, HOST_SAID, jobTimeLeft, readAgentRunEnd, waitStands, type AgentRunEnd } from "./agent-run";
import { attemptContext, NEVER_HAD } from "./attempt-cause";
import { launchedOutput } from "./exec-attempts";
import { keptPending } from "./exec-pending";
import { keptAttempts } from "./judge-attempts";
import type { StepResult } from "./workflow-engine";
import type { WorkflowRun, WorkflowStep, WorkflowStepStatus } from "./workflow.entity";

/**
 * The jobs of `agent.run` steps, and of `host.exec` steps that run detached: sent, waited for, stopped, and found again after a
 * restart of this server or of an agent. The end of a command's job is read as any command's answer is (`WorkflowEngine.finishExec`), and from then on the
 * step keeps nothing of the job.
 *
 * ⚠ A JOB'S PLACE ON ITS HOST IS ITS RECORD. The row (`automation_slots`, kind `job`, its id the job's, its holder the step) is there before
 * anything is sent and goes only when the host says the job is gone. So a job whose step has ended, was tried again or was
 * deleted is still known, is asked to stop until it is gone, and keeps its place for as long as it may be running.
 *
 * ⚠ A JOB'S END AND ITS PLACE GO IN ONE TRANSACTION (`AutomationSlots.releaseWith`), so a place that is there says that nothing of the
 * end was written yet, and one that is gone that all of it was. In two, a server that stopped between them heard the same end once
 * more, after the step had gone on from it: it wrote over what the step came to, or counted the cost a second time.
 *
 * ⚠ AN AGENT'S WORD CAN COME TWICE, LATE OR NOT AT ALL. An end written to a socket that was already dying is found only by
 * asking: every job that is waited for is asked about when its host comes back, and once a minute. Nothing here relies on a
 * state coming once or in order.
 */

type Output = Record<string, unknown>;

/** How a step ends that was cut short with its run. */
export interface Closing {
  status: WorkflowStepStatus;
  code: string;
  message: string;
}

/**
 * What became of a job's place as its end was to be written: the places that were given back, none when there was nothing to write or the
 * step is gone, and null when somebody else had given it back. `later`: the step is being worked on, and a cost written now would be lost.
 * The place stays then, and with it what is needed to write it: its host is told to stop the job again within a minute, and says the end again.
 */
export type JobPlace = string[] | null | "later";

/** What a job is told to do. */
export interface JobCall {
  command: string;
  args: string[];
  timeoutMs: number;
  cwd?: string | undefined;
  stdin?: string;
  /** The conversation it goes on in. */
  resumed?: string | null;
}

/** What a step keeps of its job while it waits. */
interface HeldJob {
  id: string;
  command: string;
  /** The folder it was given; a step that goes on in its conversation works there too. */
  cwd?: string | null;
  /** The conversation it goes on in. */
  resumed?: string;
  /** When the server gives the job up (`AGENT_RUN_GRACE_MS`). Set once. */
  deadlineAt: string;
  /** The host has said that it runs, or ran. */
  seen?: boolean;
  startedAt?: string;
  /** The host never had it: the start is sent again, under the same id. */
  again?: boolean;
  stop?: { at: string; why: "timeout" | "host-removed" | "ended"; unconfirmed?: boolean; close?: Closing };
  end?: AgentRunEnd & { endedAt: string | null };
}

export interface AgentRunDeps {
  steps: Repository<WorkflowStep>;
  slots: AutomationSlots;
  jobs: Pick<AgentJobsService, "ability" | "streams" | "start" | "stop" | "check">;
  live: Pick<LiveOutputs, "begin" | "forget"> | null;
  now(): number;
  audit(entry: AuditEntry): void;
  /** An open page is told to read the organization's runs again. */
  changed(organizationId: string): void;
  wake(stepId: string, delayMs?: number): Promise<void>;
  wakeWaiting(key: string): Promise<void>;
  wakePlaces(resources: string[]): Promise<void>;
  /** A step was closed here: its places and its live output go, and its run goes on. */
  closed(step: WorkflowStep): Promise<void>;
  /** Counts what a job cost whose step gave it up, and gives its place back with that. */
  lateCost(stepId: string, jobId: string, said: Output): Promise<JobPlace>;
  /** A command's job is over: its answer goes onto the step, or counts as what came too late, and its place goes back. False when its run is gone. */
  answered(step: WorkflowStep, hostId: string, result: ExecResult & { sent: boolean }): Promise<boolean>;
  /** Runs `write`, which puts an end onto the step, with what this job cost of all that its conversation did (`countingTotal`). */
  counted(within: EntityManager, step: Pick<WorkflowStep, "runId">, said: Output, write: (said: Output, steps: Repository<WorkflowStep>) => Promise<boolean>): Promise<void>;
  runOf(runId: string): Promise<WorkflowRun | null>;
  /** Whether the host is one of the fleet still: asked of the database, as another server may have removed it. */
  hostThere(hostId: string): Promise<boolean>;
  /** How long the removal of a host waits for its jobs to be gone. */
  leavingMs?: number;
}

const stepPatch = (patch: Partial<WorkflowStep>): QueryDeepPartialEntity<WorkflowStep> => patch as QueryDeepPartialEntity<WorkflowStep>;
/** A host's time, in seconds, as the steps keep times. */
const isoOf = (seconds: number): string => new Date(seconds * 1000).toISOString();
const isOutput = (value: unknown): value is Output => typeof value === "object" && value !== null && !Array.isArray(value);
const ACTIVE: WorkflowStepStatus[] = ["queued", "running", "waiting"];
const PATCH_TRIES = 8;
const UNCONFIRMED = "JOB_STOP_UNCONFIRMED";
const removedBefore = (who: "Claude" | "the command"): string => `The host was removed before ${who} started`;

const fail = (code: string, message: string, retry: "auto" | "policy" | "never" = "never", output?: Output): StepResult => ({ kind: "done", status: "failed", code, message, retry, ...(output ? { output } : {}) });
const attention = (code: string, message: string, output: Output, asRead?: Date): StepResult => ({ kind: "attention", code, message, output, ...(asRead ? { asRead } : {}) });

/** The kinds of step whose work can be a job. */
export const JOB_STEPS: readonly string[] = ["agent.run", "host.exec"];
const isCommand = (step: Pick<WorkflowStep, "nodeType">): boolean => step.nodeType === "host.exec";
/** What an output of `step` has beside its job, for a write that takes the job away or changes it. */
const besideJob = (step: Pick<WorkflowStep, "nodeType" | "output">): Output => {
  if (!isCommand(step)) return { ...keptAttempts(step.output) };
  const { job: _job, ...rest } = step.output ?? {};
  return rest;
};

/** The job a step waits for; null when it has none. */
export function heldJob(step: Pick<WorkflowStep, "nodeType" | "output" | "dispatchId">): HeldJob | null {
  const job = JOB_STEPS.includes(step.nodeType) && isOutput(step.output?.job) ? (step.output.job as unknown as HeldJob) : null;
  return job && step.dispatchId === job.id ? job : null;
}

/** Whether this step's next look may start its job: an `agent.run` has none yet, or its host never had the one it has. */
export function startsJob(step: Pick<WorkflowStep, "nodeType" | "output" | "dispatchId">): boolean {
  const job = heldJob(step);
  if (job) return Boolean(job.again && !job.stop && !job.end);
  return !isCommand(step) && JOB_STEPS.includes(step.nodeType) && step.dispatchId === null;
}

/**
 * What is written with the end of a job: the step is due. Its wake follows, but a server that stops first takes that with it, and
 * the step may have hours to wait by its own times. The sweep looks at one that is due within a minute.
 */
export const dueNow = (at: Date): { wakeAt: Date } => ({ wakeAt: at });

/** The host's places for jobs, as a step in line for one waits under them. */
const jobFamily = (hostId: string): string => `host:${hostId}:job`;

/** The key a step waits under until its host is there. */
export const jobHostKey = (hostId: string): string => `host:${hostId}`;

export class AgentRunJobs {
  private readonly logger = new ProductLogger(AgentRunJobs.name);

  constructor(private readonly deps: AgentRunDeps) {}

  private date(offsetMs = 0): Date {
    return new Date(this.deps.now() + offsetMs);
  }

  /** Takes a place on the host, records the job on the step and sends it; or sends again, under its id, one the host never had. */
  async start(run: WorkflowRun, step: WorkflowStep, hostId: string, { command, args, timeoutMs: limitMs, cwd, stdin, resumed = null }: JobCall): Promise<StepResult> {
    const before = heldJob(step);
    const jobId = before?.id ?? randomUUID();
    const deadlineAt = before ? new Date(before.deadlineAt) : this.date(limitMs + AGENT_RUN_GRACE_MS);
    const attempt = await attemptContext({ run, step }, this.deps);
    if (!before) {
      const family = jobFamily(hostId);
      const place = await this.deps.slots.claimOne(
        Array.from({ length: HOST_JOB_CAPACITY }, (_, index) => `${family}#${index}`),
        { id: jobId, organizationId: run.organizationId, hostId, kind: "job", holderId: step.id, expiresAt: new Date(deadlineAt.getTime() + AGENT_RUN_REMEMBERED_MS) },
      );
      if (!place) return { kind: "blocked", wakeKey: family, hostId, ...(await this.inLine(step, HELD_BY_FULL)) };
      const job: HeldJob = { id: jobId, command, ...(isCommand(step) ? {} : { cwd: cwd ?? null }), ...(resumed ? { resumed } : {}), deadlineAt: deadlineAt.toISOString() };
      const output = { ...(await this.launched(step)), job };
      const recorded = await this.alone(hostId, resumed, jobId, async (steps) => {
        const moved = await steps.update({ id: step.id, status: "running", dispatchId: IsNull() }, stepPatch({ dispatchId: jobId, hostId, output, updatedAt: this.date() }));
        return (moved.affected ?? 0) > 0;
      });
      if (!recorded) {
        await this.release(jobId);
        return recorded === null ? conversationBusy(ANOTHER_STEP, keptAttempts(step.output)) : fail("STEP_CONFLICT", "Another loop changed this step");
      }
      // ⚠ ASKED AFTER THE JOB IS WRITTEN DOWN, NOT BEFORE. The removal of a host leaves a step that only begins alone (`removed`), so one of the
      // two has to see the other: it finds this job, or its host is gone here.
      if (!(await this.deps.hostThere(hostId))) return this.hostGone({ ...step, dispatchId: jobId, hostId, output });
      // ⚠ NOT AGAIN FOR A COMMAND THAT SAID "NOT FINISHED YET" and is asked once more: a wait asks hundreds of times, and its answers that
      // are alike have one row too (`auditedCall`, whose `alike` is there after such an answer only).
      if (!isCommand(step) || keptPending(output).pending?.alike === undefined) this.audit(run, step, hostId, { phase: "started", command, argCount: args.length });
    } else if ((await this.alone(hostId, resumed, jobId, (steps) => this.put(step.id, jobId, (held) => ({ ...held, again: false }), steps))) === null) {
      await this.giveUp(step);
      return conversationBusy(ANOTHER_STEP, keptAttempts(step.output));
    }
    const timeoutMs = jobTimeLeft(limitMs, deadlineAt.getTime(), this.deps.now());
    if (timeoutMs !== null) {
      const stream = this.deps.jobs.streams(hostId);
      if (!before) this.deps.live?.begin(jobId, hostId, step.id, stream);
      const job: AgentJobStart = {
        jobId, command, args, cwd: cwd ?? null, timeoutMs, ...(stdin !== undefined ? { stdin } : {}),
        context: { runId: run.id, workflowId: run.workflowId, nodeId: step.nodeId, ...attempt },
        ...(stream ? { stream } : {}),
      };
      // ⚠ NOT SENT IS NOT A FAILURE: the host went away a moment ago, and is asked when it comes back (`ready`).
      this.deps.jobs.start(hostId, job);
    }
    return this.waiting(jobId, hostId, deadlineAt, deadlineAt);
  }

  /**
   * What a detached command that goes back in line says of why (`heldFor`): `full` or `earlier`. Nothing where it says so already, so that a
   * step woken again and again is not news each time, and nothing for an `agent.run`, which has told the two apart since it came.
   * ⚠ ONTO WHAT THE ROW HOLDS NOW, not when this look began: an earlier attempt's cost may have come since. The start takes it off (`launchedOutput`).
   */
  async inLine(step: WorkflowStep, heldFor: string): Promise<{ output?: Output }> {
    if (!isCommand(step)) return {};
    const output = (await this.deps.steps.findOne({ where: { id: step.id } }))?.output;
    return output?.heldFor === heldFor ? {} : { output: { ...output, heldFor } };
  }

  /**
   * Runs `write`, which puts down a job that is sent now, or sent again; null when another job on the host goes on in the same conversation:
   * two at once would each write their turns into the one file of it.
   *
   * ⚠ ASKED AND WRITTEN IN ONE GO, ONE STEP AT A TIME FOR EACH CONVERSATION. Of two that begin at the same moment the second reads
   * what the first wrote, so exactly one starts. Without that both start, or each gives way to the other, and with equal retries so
   * they go on.
   */
  private async alone<T>(hostId: string, resumed: string | null, jobId: string, write: (steps: Repository<WorkflowStep>) => Promise<T>): Promise<T | null> {
    const { steps } = this.deps;
    if (!resumed) return write(steps);
    const postgres = steps.manager.connection.options.type === "postgres";
    const work = async (manager: EntityManager): Promise<T | null> => {
      // SQLite has one connection, which the transaction has for itself.
      if (postgres) await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`conversation:${hostId}/${resumed}`]);
      const busy = (await this.jobsOn(hostId, manager)).some(({ id, step }) => id !== jobId && step !== null && heldJob(step)?.resumed === resumed);
      return busy ? null : write(manager.getRepository(steps.target));
    };
    // READ COMMITTED by name: who waited for the lock must see what its last holder wrote.
    return postgres ? steps.manager.transaction("READ COMMITTED", work) : steps.manager.transaction(work);
  }

  /** The host of a job that was not sent yet is not there any more: nothing ran, and the step lets go of the job and its place. */
  private async hostGone(step: WorkflowStep): Promise<StepResult> {
    await this.giveUp(step);
    const output = besideJob(step);
    return isCommand(step) ? fail("EXEC_NOT_SENT", removedBefore("the command"), "never", output) : fail("AGENT_RUN_HOST_REMOVED", removedBefore("Claude"), "never", output);
  }

  /** A job its host never had is not sent again: the step lets go of it, and its place goes back. Should the old start turn up after all, it is stopped (`take`). */
  async giveUp(step: WorkflowStep): Promise<void> {
    const job = heldJob(step);
    if (!job) return;
    const given = await this.alongside((steps) => steps.update({ id: step.id, dispatchId: job.id, status: "running" }, stepPatch({ dispatchId: null, output: besideJob(step), updatedAt: this.date() })));
    if (!given.affected) return;
    if (step.hostId) this.deps.live?.forget(step.hostId, job.id);
    await this.release(job.id);
  }

  /** What the output holds as the job is sent. ⚠ A COMMAND'S AS IT IS NOW, not when this look began: an earlier attempt's cost may have come since. */
  private async launched(step: WorkflowStep): Promise<Output> {
    if (!isCommand(step)) return besideJob(step);
    return launchedOutput((await this.deps.steps.findOne({ where: { id: step.id } }))?.output, this.date());
  }

  /**
   * A step whose next look would start its job, while its run or the organization's automation is paused. Its wait for a host
   * stands still. ⚠ A JOB ITS HOST NEVER HAD IS GIVEN UP, with its place: a pause can outlast the job's time and the place's.
   * After the pause the step makes a new one, with its whole time; should the old start turn up after all, it is stopped (`take`).
   */
  async stand(step: WorkflowStep): Promise<void> {
    const job = heldJob(step);
    // As it was read: the host's word about the job can have come since.
    const here = { id: step.id, updatedAt: step.updatedAt };
    if (!job) {
      const output = waitStands(step.output);
      if (output) await this.deps.steps.update(here, stepPatch({ output, updatedAt: this.date() }));
      return;
    }
    // A command waits for no host: it goes back in line, as one that was not sent yet.
    const then: Partial<WorkflowStep> = isCommand(step) ? { status: "queued", wakeKind: null, wakeKey: null } : { wakeKind: "job", wakeKey: step.hostId ? jobHostKey(step.hostId) : null };
    const given = await this.deps.steps.update(here, stepPatch({ ...then, dispatchId: null, deadlineAt: null, wakeAt: null, output: { ...besideJob(step), ...(isCommand(step) ? {} : NEVER_HAD) }, updatedAt: this.date() }));
    if (!given.affected) return;
    if (step.hostId) this.deps.live?.forget(step.hostId, job.id);
    await this.release(job.id);
  }

  private waiting(jobId: string, hostId: string | null, deadlineAt: Date, wakeAt: Date): StepResult {
    // ⚠ NO OUTPUT HERE: the host's answer can land before this is applied, and is on the step's output.
    return { kind: "wait", wakeKind: "job", wakeKey: jobId, hostId, deadlineAt, wakeAt };
  }

  /** A step that has a job looks: at its end, at the time, or only whether it still has to wait. */
  async look(step: WorkflowStep): Promise<StepResult> {
    const job = heldJob(step);
    if (!job) return fail("STEP_ERROR", "The job of this step is not recorded");
    if (job.end) return settled(step, job, job.end);
    const deadlineAt = new Date(job.deadlineAt);
    if (!job.stop && deadlineAt.getTime() > this.deps.now()) return this.waiting(job.id, step.hostId, deadlineAt, deadlineAt);
    if (!job.stop) {
      const asked = await this.ask(step, job, "timeout");
      if (asked) return this.waiting(job.id, step.hostId, deadlineAt, this.date(AGENT_RUN_STOP_WAIT_MS));
      return this.notConfirmed(step, "timeout");
    }
    const until = Date.parse(job.stop.at) + AGENT_RUN_STOP_WAIT_MS;
    if (job.stop.unconfirmed || until <= this.deps.now()) return this.notConfirmed(step, job.stop.why);
    return this.waiting(job.id, step.hostId, deadlineAt, new Date(until));
  }

  /** Records that the job is to stop and says so to its host; false when the host is not there to hear it. */
  private async ask(step: WorkflowStep, job: HeldJob, why: "timeout" | "host-removed" | "ended", close?: Closing): Promise<boolean> {
    const at = this.date().toISOString();
    await this.patch(step.id, job.id, (held) => (held.end ? held : { ...held, stop: { ...held.stop, at, why, ...(close ? { close } : {}) } }));
    return step.hostId !== null && this.deps.jobs.stop(step.hostId, job.id);
  }

  /** ⚠ FROM THE ROW AS IT IS NOW, AND WRITTEN ONLY IF IT STILL IS (`asRead`): the job's end, with its answer and its cost, can come meanwhile. */
  private async notConfirmed(step: WorkflowStep, why: "timeout" | "host-removed" | "ended"): Promise<StepResult> {
    const now = await this.deps.steps.findOneOrFail({ where: { id: step.id } });
    const job = heldJob(now);
    // A command's answer came meanwhile, and took the job's place: the wake it sent looks again.
    if (!job && isCommand(now) && now.dispatchId) return { kind: "wait", wakeKind: "job", wakeKey: now.dispatchId, hostId: now.hostId };
    if (!job) return fail("STEP_ERROR", "The job of this step is not recorded");
    if (job.end) return settled(now, job, job.end);
    return attention(unconfirmedCode(now), unconfirmedMessage(now, why, job), { ...besideJob(now), job: { ...job, stop: { ...job.stop, at: job.stop?.at ?? this.date().toISOString(), why, unconfirmed: true } } }, now.updatedAt);
  }

  /**
   * A step with a job is to be closed with its run. ⚠ IT IS NOT CLOSED BEFORE ITS JOB IS GONE, or until that could not be
   * confirmed. False for a step without one, which its caller closes itself.
   */
  async close(step: WorkflowStep, closing: Closing): Promise<boolean> {
    // ⚠ ROUND AGAIN AFTER EVERY WRITE OF ANOTHER'S, AND AFTER `ask`, WHICH WRITES THE ROW ITSELF: what is written below is held to the
    // row as it was read, and a step that is left as it is here is looked at again only minutes later.
    for (let unheard = false; ; ) {
      const now = await this.deps.steps.findOne({ where: { id: step.id } });
      const job = now && heldJob(now);
      if (!now || !job || !ACTIVE.includes(now.status)) return false;
      const { stop } = job;
      if (job.end) {
        if (await this.closeAs(now, job, job.end, stop?.close ?? closing)) return true;
      } else if (!stop?.close) {
        if (await this.ask(now, job, "ended", closing)) {
          await this.deps.steps.update({ id: now.id, dispatchId: job.id, status: In(ACTIVE) }, { status: "waiting", wakeKind: "job", wakeKey: job.id, wakeAt: this.date(AGENT_RUN_STOP_WAIT_MS), updatedAt: this.date() });
          await this.deps.wake(now.id, AGENT_RUN_STOP_WAIT_MS);
          return true;
        }
        unheard = true;
      } else if (unheard || stop.unconfirmed || Date.parse(stop.at) + AGENT_RUN_STOP_WAIT_MS <= this.deps.now()) {
        if (await this.closeAs(now, job, null, stop.close)) return true;
      } else {
        return true;
      }
    }
  }

  /** Writes the end of a step, as it was read; false when the row has moved since, and nothing was written: the job's end may have come. */
  private async closeAs(step: WorkflowStep, job: HeldJob, end: HeldJob["end"] | null, closing: Closing): Promise<boolean> {
    const known = end && !(end.state === "unknown" && job.seen) && end.state !== "lost";
    const output: Output = end
      ? { ...end.said, ...jobFacts(job, end), ...keptAttempts(step.output) }
      : { ...besideJob(step), job: { ...job, stop: { at: job.stop?.at ?? this.date().toISOString(), why: "ended", close: closing, unconfirmed: true } } };
    const said = known ? closing : end ? { ...closing, code: "AGENT_RUN_LOST", message: LOST } : { ...closing, code: unconfirmedCode(step), message: unconfirmedMessage(step, "ended", job) };
    const moved = await this.deps.steps.update(
      { id: step.id, dispatchId: job.id, status: In(ACTIVE), updatedAt: step.updatedAt },
      stepPatch({ ...said, output, finishedAt: this.date(), wakeKind: null, wakeKey: null, wakeAt: null, updatedAt: this.date() }),
    );
    if (!moved.affected) return false;
    await this.deps.closed(step);
    return true;
  }

  /** What a host says of a job. ⚠ ONLY OF A JOB THAT WENT TO THAT HOST: an agent that names another host's is not heard. */
  async take(hostId: string, state: AgentJobState): Promise<void> {
    const jobId = state.jobId.toLowerCase();
    const place = (await this.deps.slots.ofKind("job", hostId)).find((slot) => slot.id === jobId);
    if (!place) {
      // ⚠ A `running` THAT COMES AFTER ITS STOP, or of a job nobody remembers: nobody waits for it, so it may not go on unseen.
      if (state.state === "running" && state.code !== UNCONFIRMED) {
        this.logger.warn(`Stop a job nobody waits for host=${hostId} job=${jobId}`);
        this.deps.jobs.stop(hostId, jobId);
      }
      return;
    }
    const stepId = place.holderId;
    const step = await this.deps.steps.findOne({ where: { id: stepId } });
    const job = step && ACTIVE.includes(step.status) ? heldJob(step) : null;
    const waited = step && job?.id === jobId ? job : null;
    if (state.state === "running") {
      if (!step || !waited) {
        // Its step is over. One that could not be seen gone is asked again by the next look, not at once.
        if (state.code !== UNCONFIRMED) this.deps.jobs.stop(hostId, jobId);
        return;
      }
      const unconfirmed = state.code === UNCONFIRMED && waited.stop !== undefined;
      if (waited.seen && !unconfirmed) return;
      await this.patch(stepId, jobId, (held) => ({
        ...held, seen: true, again: false,
        ...(held.startedAt === undefined && state.startedAt ? { startedAt: isoOf(state.startedAt) } : {}),
        ...(unconfirmed && held.stop ? { stop: { ...held.stop, unconfirmed: true } } : {}),
      }));
      if (!waited.seen) this.deps.changed(step.organizationId);
      if (unconfirmed) await this.deps.wake(stepId);
      return;
    }
    if (waited && state.state === "unknown" && !state.code && !waited.seen && !waited.stop) {
      // The start never got there. The step sends it again, with its prompt, which is kept nowhere.
      await this.patch(stepId, jobId, (held) => (held.seen || held.end ? held : { ...held, again: true }));
      await this.deps.wake(stepId);
      return;
    }
    if (step && isCommand(step) && (await this.deps.answered(step, hostId, commandAnswer(jobId, state, heldJob(step))))) {
      this.deps.live?.forget(hostId, jobId);
      await this.deps.wakeWaiting(jobHostKey(hostId));
      this.deps.changed(step.organizationId);
      return;
    }
    const end = readAgentRunEnd(state);
    if (!end) return;
    let released: JobPlace = [];
    if (step && waited) released = await this.deps.slots.releaseWith(jobId, (manager) => this.putEnd(manager, step, jobId, state, end));
    // ⚠ ASKED OF THE ROW, NOT OF WHAT WAS READ ABOVE: the step can have given the job up since.
    if (step && released?.length === 0) released = await this.gone(step, jobId, end, state.endedAt ? isoOf(state.endedAt) : null);
    // The same end, twice: whoever took the place wrote it, and does what follows.
    if (!released || released === "later") return;
    this.deps.live?.forget(hostId, jobId);
    if (released.length > 0) await this.deps.wakePlaces(released);
    else released = await this.release(jobId);
    // Another step of its workflow may have waited for this one to be gone (`earlier`).
    await this.deps.wakeWaiting(jobHostKey(hostId));
    // ⚠ ONLY WHO GAVE THE PLACE BACK WRITES IT DOWN, AND TELLS THE PAGES: the same end can come twice. They are told here, as the
    // step may stay as it is for long: in a run that waits for a person.
    if (released.length > 0 && step) this.deps.changed(step.organizationId);
    const run = released.length > 0 && step ? await this.deps.runOf(step.runId) : null;
    if (run && step) this.audit(run, step, hostId, { phase: "ended", state: end.state, exitCode: end.exitCode, code: end.code, timedOut: end.timedOut, stdoutBytes: Buffer.byteLength(state.stdout, "utf8"), stderrBytes: Buffer.byteLength(state.stderr, "utf8") });
    if (waited) await this.deps.wake(stepId);
  }

  /** Puts the end onto the step that waits for it, which is settled by it at its next look; false when it does not wait for it any more. */
  private async putEnd(within: EntityManager, step: WorkflowStep, jobId: string, state: AgentJobState, end: AgentRunEnd): Promise<boolean> {
    let kept = false;
    await this.deps.counted(within, step, end.said, async (said, steps) => {
      const put = await this.put(step.id, jobId, (held) => (held.end ? held : { ...held, ...(held.startedAt === undefined && state.startedAt ? { startedAt: isoOf(state.startedAt) } : {}), end: { ...end, said, endedAt: state.endedAt ? isoOf(state.endedAt) : null } }), steps);
      kept = put !== "gone";
      return put === "written";
    });
    return kept;
  }

  /**
   * A job is gone whose step had given it up: the step says so now, and what it cost counts. ⚠ WITH WHAT ANY FINISHED STEP KEEPS OF ITS JOB, the
   * folder above all: a later step that goes on in its conversation (`resume`) works there.
   */
  private async gone(step: WorkflowStep, jobId: string, end: AgentRunEnd, endedAt: string | null): Promise<JobPlace> {
    if (step.dispatchId !== jobId || !heldJob(step)) return this.deps.lateCost(step.id, jobId, end.said);
    for (let tries = 0; tries < PATCH_TRIES; tries++) {
      const now = await this.deps.steps.findOne({ where: { id: step.id, dispatchId: jobId } });
      const job = now && heldJob(now);
      if (!now || !job) return this.deps.lateCost(step.id, jobId, end.said);
      const released = await this.deps.slots.releaseWith(jobId, async (manager) => {
        let moved = false;
        await this.deps.counted(manager, now, end.said, async (said, steps) => {
          moved = ((await steps.update({ id: step.id, dispatchId: jobId, updatedAt: now.updatedAt }, stepPatch({ output: { ...now.output, ...said, ...jobFacts(job, { ...end, endedAt }), goneAt: this.date().toISOString() }, updatedAt: this.date() }))).affected ?? 0) > 0;
          return moved;
        });
        return moved;
      });
      if (released?.length !== 0) return released;
    }
    return "later";
  }

  /** A host's agent is back: it is asked about every job that is waited for, and told again to stop the others. */
  async ready(hostId: string): Promise<void> {
    await this.tell(hostId);
    await this.deps.wakeWaiting(jobHostKey(hostId));
  }

  /**
   * Once a minute: an end that nobody heard is found, and a job nobody waits for is stopped. So is what the removal of a host left: a server
   * can stop before it was told of that, or with a step that only began.
   */
  async sweep(): Promise<void> {
    const hosts = new Set((await this.deps.slots.ofKind("job")).map((slot) => slot.hostId));
    for (const hostId of hosts) {
      if (this.deps.jobs.ability(hostId) === "jobs") await this.tell(hostId);
      else if (!(await this.deps.hostThere(hostId))) await this.removed(hostId);
    }
  }

  private async tell(hostId: string): Promise<void> {
    // ⚠ NOTHING OF ONE THAT BEGINS: its step has not written it down yet, and what is said here may reach the host before its start or
    // after it. A host that has no such job yet says so, which gives the place away, and the job is then one nobody waits for.
    const jobs = (await this.jobsOn(hostId)).filter(({ begins }) => !begins);
    for (const { id, waited } of jobs) if (!waited) this.deps.jobs.stop(hostId, id);
    const ask = jobs.flatMap(({ id, waited }) => (waited ? [id] : []));
    if (ask.length > 0) this.deps.jobs.check(hostId, ask);
  }

  /**
   * The jobs a host was sent and has not said to be gone. `waited`: their step waits for their end; the others are to stop. `begins`: a
   * step has its place and has not written its job down yet. ⚠ NOT WHAT A STEP LEFT THAT WAS TRIED AGAIN: that place is older than the attempt.
   * And not told by the row's last write (`updatedAt`): a wake writes the row too, while the step is worked on.
   */
  private async jobsOn(hostId: string, within?: EntityManager): Promise<{ id: string; step: WorkflowStep | null; waited: boolean; begins: boolean }[]> {
    const places = await this.deps.slots.ofKind("job", hostId, within);
    if (places.length === 0) return [];
    const steps = await (within?.getRepository(this.deps.steps.target) ?? this.deps.steps).find({ where: { id: In(places.map((place) => place.holderId)) } });
    return places.map(({ id, holderId, createdAt }) => {
      const step = steps.find((one) => one.id === holderId) ?? null;
      const job = step && ACTIVE.includes(step.status) ? heldJob(step) : null;
      return { id, step, waited: job?.id === id && !job.stop, begins: step?.status === "running" && step.dispatchId === null && step.startedAt !== null && createdAt >= step.startedAt };
    });
  }

  /**
   * Whether a job that this workflow started on the host is to stop and may still work there: it is being stopped, or that could not
   * be confirmed. ⚠ NOTHING OF THE WORKFLOW STARTS BESIDE IT, as it may write in the same folder; its host is told to stop it whenever
   * it answers (`tell`). Over when the host says that it is gone or not known, and when the host is removed. One that begins at the same
   * moment is no earlier one: it would hold the other back with nothing to wake it.
   */
  async earlier(hostId: string, workflowId: string): Promise<boolean> {
    for (const { step, waited, begins } of await this.jobsOn(hostId)) {
      if (!waited && !begins && step && (await this.deps.runOf(step.runId))?.workflowId === workflowId) return true;
    }
    return false;
  }

  /**
   * A host is about to be removed: its jobs are told to stop while there is still a connection, and given a moment for it.
   * ⚠ ONE THAT BEGINS IS TOLD ONCE IT IS WRITTEN DOWN, and is waited for: told before, the host would say that it knows no such job, which
   * gives the place away (`tell`), and would start it after that.
   */
  async leaving(hostId: string): Promise<void> {
    const told = new Set<string>();
    for (let ms = 0; ; ms += 100) {
      const jobs = await this.jobsOn(hostId);
      for (const { id, step, waited, begins } of jobs) {
        if (begins || told.has(id)) continue;
        told.add(id);
        const job = waited && step ? heldJob(step) : null;
        if (step && job) await this.ask(step, job, "host-removed");
        else this.deps.jobs.stop(hostId, id);
      }
      if (jobs.length === 0 || this.deps.jobs.ability(hostId) !== "jobs" || ms >= (this.deps.leavingMs ?? 3_000)) return;
      await new Promise((next) => setTimeout(next, 100));
    }
  }

  /**
   * The host was removed: nothing more is heard from it. ⚠ NOT THE PLACE OF A STEP THAT BEGINS: there is no job yet to write the reason onto.
   * It finds out by itself (`start`) and gives its place back with a reason; after a server that stopped, the sweep does.
   */
  async removed(hostId: string): Promise<void> {
    for (const { id, step, begins } of await this.jobsOn(hostId)) {
      if (begins) continue;
      const at = this.date().toISOString();
      if (step) await this.patch(step.id, id, (held) => (held.end ? held : { ...held, stop: { at, why: "host-removed", ...held.stop, unconfirmed: true } }));
      await this.release(id);
      if (step) await this.deps.wake(step.id);
    }
    await this.deps.wakeWaiting(jobHostKey(hostId));
  }

  private async release(jobId: string): Promise<string[]> {
    const released = await this.deps.slots.releaseClaim(jobId);
    await this.deps.wakePlaces(released);
    return released;
  }

  /** Changes what an active step keeps of its job; false when it is not active, or not with this job. */
  private async patch(stepId: string, jobId: string, change: (held: HeldJob) => HeldJob): Promise<boolean> {
    return (await this.alongside((steps) => this.put(stepId, jobId, change, steps))) !== "gone";
  }

  /**
   * Runs a write onto a step that another loop or server may be writing at that moment. READ COMMITTED by name, as in `alone`: who waited for
   * the other's write goes on from it, where a server whose default is stricter refuses the write.
   */
  private async alongside<T>(write: (steps: Repository<WorkflowStep>) => Promise<T>): Promise<T> {
    const { steps } = this.deps;
    if (steps.manager.connection.options.type !== "postgres") return write(steps);
    return steps.manager.transaction("READ COMMITTED", (manager) => write(manager.getRepository(steps.target)));
  }

  /**
   * `same`: `change` left it as it was. With its end the step is due at once (`dueNow`).
   * ⚠ READ AGAIN WHEN THE ROW MOVED: a loop and a host's word write it at once.
   */
  private async put(stepId: string, jobId: string, change: (held: HeldJob) => HeldJob, steps: Repository<WorkflowStep>): Promise<"written" | "same" | "gone"> {
    for (let tries = 1; ; tries++) {
      const step = await steps.findOne({ where: { id: stepId, dispatchId: jobId, status: In(ACTIVE) } });
      const held = step && heldJob(step);
      if (!step || !held) return "gone";
      const next = change(held);
      if (next === held) return "same";
      const asRead = tries < PATCH_TRIES ? { updatedAt: step.updatedAt } : {};
      const moved = await steps.update({ id: stepId, dispatchId: jobId, status: In(ACTIVE), ...asRead }, stepPatch({ output: { ...step.output, job: next }, ...(next.end && !held.end ? dueNow(this.date()) : {}), updatedAt: this.date() }));
      if (moved.affected) return "written";
    }
  }

  /** ⚠ NAMES, CODES AND LENGTHS ONLY: never the prompt, an argument's value or what Claude wrote. */
  private audit(run: WorkflowRun, step: WorkflowStep, hostId: string, metadata: Record<string, string | number | boolean | null>): void {
    this.deps.audit({ action: isCommand(step) ? "workflow.exec" : "workflow.agent-run", actorId: run.ownerId, actorName: run.ownerName, targetType: "host", targetId: hostId, metadata: { runId: run.id, workflowId: run.workflowId, nodeId: step.nodeId, ...metadata } });
  }
}

const LOST = "The host can no longer say how Claude's run ended: it restarted, or what watched the run was ended. Claude may have done its work. Look at the host before trying again";

const unconfirmedCode = (step: Pick<WorkflowStep, "nodeType">): string => (isCommand(step) ? "EXEC_STOP_UNCONFIRMED" : UNCONFIRMED);

function unconfirmedMessage(step: Pick<WorkflowStep, "nodeType">, why: "timeout" | "host-removed" | "ended", job: HeldJob): string {
  const who = isCommand(step) ? "the command" : "Claude";
  const then = `It could not be confirmed that ${who} stopped`;
  if (why === "host-removed") return `${then}: the host was removed. It may still work there until its time limit`;
  const again = "pdmux asks the host again when it answers";
  return why === "timeout" ? `The time limit passed${job.seen ? "" : `, and the host never said that ${who} started`}. ${then}; ${again}` : `The run ended before this step finished. ${then}; ${again}`;
}

/** The host could not start the job: no such folder, for one. Nothing ran. */
export const JOB_START_FAILED = "JOB_START_FAILED";

/** The host can no longer say how a command's job ended. */
export const JOB_LOST = "JOB_LOST";

/** How a command's job ended, as the answer of a command that did not run detached would have said it. */
function commandAnswer(jobId: string, state: AgentJobState, held: HeldJob | null): ExecResult & { sent: boolean } {
  const { stdout, stderr, truncated, timedOut } = state;
  const answer = { commandId: jobId, exitCode: state.exitCode ?? -1, stdout, stderr, truncated, timedOut, code: null, message: "", sent: true };
  const why = held?.stop?.why;
  if (state.state === "lost" || (state.state === "unknown" && !state.code && held?.seen)) return { ...answer, code: JOB_LOST };
  if (state.state === "unknown") {
    const unsent = { ...answer, sent: false };
    if (state.code === "JOB_LIMIT") return { ...unsent, code: state.code, message: "The host already runs as many jobs as it takes" };
    if (state.code === "JOBS_UNSUPPORTED") return { ...unsent, code: "EXEC_DETACHED_UNSUPPORTED", message: "This host cannot run a command detached, so nothing was started" };
    if (state.code) return { ...unsent, code: state.code, message: state.message || "The host started nothing" };
    return { ...unsent, message: why === "host-removed" ? removedBefore("the command") : "The host did not start the command within its time limit" };
  }
  if (state.state === "exited" || why === "timeout") return { ...answer, timedOut: timedOut || state.state === "stopped" };
  return { ...answer, code: "EXEC_STOPPED", message: why === "host-removed" ? "The command was stopped because its host was removed" : "The command was stopped on the host" };
}

const ANOTHER_STEP = "another step works in it on the host";

/** A step that would go on in a conversation somebody works in. Its own `retry` may ask again. */
export const conversationBusy = (by: string, output?: Output): StepResult =>
  fail("AGENT_RUN_CONVERSATION_BUSY", `Claude was not started, because the conversation it would go on in is in use: ${by}`, "policy", output);

/** What a finished step keeps of its job. */
function jobFacts(job: HeldJob, end: HeldJob["end"]): Output {
  return { jobId: job.id, command: job.command, ...(job.cwd !== undefined ? { cwd: job.cwd } : {}), ...(job.startedAt ? { startedAt: job.startedAt } : {}), ...(end?.endedAt ? { endedAt: end.endedAt } : {}), timedOut: end?.timedOut === true };
}

/** What a step comes to by its job's end. */
function settled(step: WorkflowStep, job: HeldJob, end: NonNullable<HeldJob["end"]>): StepResult {
  const output: Output = { ...end.said, ...jobFacts(job, end), ...keptAttempts(step.output) };
  if (end.state === "lost" || (end.state === "unknown" && job.seen)) return attention("AGENT_RUN_LOST", LOST, output);
  if (end.state === "unknown") {
    // Nothing was started, so every sentence says what to do about that.
    if (end.code === "JOB_LIMIT") return fail("JOB_LIMIT", "The host already runs as many jobs as it takes", "auto", output);
    if (end.code === "COMMAND_NOT_FOUND") return fail("COMMAND_NOT_FOUND", `${job.command} was not found${HOST_SAID}${end.message}`.trim(), "never", output);
    if (end.code === "JOBS_UNSUPPORTED") return fail("JOBS_UNSUPPORTED", "This host cannot run Claude apart from its agent, so nothing was started", "never", output);
    if (end.code) return fail(end.code, `Nothing was started${HOST_SAID}${end.message || end.code}`, "policy", output);
    return job.stop?.why === "host-removed"
      ? fail("AGENT_RUN_HOST_REMOVED", removedBefore("Claude"), "never", output)
      : fail("AGENT_RUN_NOT_STARTED", "The host did not start Claude within the time limit", "policy", output);
  }
  // ⚠ A RUN THAT ENDED WELL JUST BEFORE ITS STOP ENDED WELL: its work is done and paid for.
  if (end.state === "exited" && !end.timedOut) {
    return end.problem ? fail(end.problem.code, end.problem.message, "policy", output) : { kind: "done", status: "succeeded", output };
  }
  if (job.stop?.why === "host-removed") return fail("AGENT_RUN_HOST_REMOVED", "Claude was stopped because its host was removed", "never", output);
  if (end.timedOut || job.stop?.why === "timeout") return fail("AGENT_RUN_TIMEOUT", "Claude did not finish within the step's time limit and was stopped", "policy", output);
  return fail("AGENT_RUN_STOPPED", "Claude was stopped on the host", "never", output);
}
