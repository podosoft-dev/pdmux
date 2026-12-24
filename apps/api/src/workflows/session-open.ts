import { createHash } from "node:crypto";
import { aiStartBlocked } from "@pdmux/core";
import type { Repository } from "typeorm";

import type { AuditEntry } from "../audit/audit-events";
import type { AutomationSlot } from "../automation/automation-slot.entity";
import { uuidOf, type AiPlace, type AutomationSlots, type PickLimit } from "../automation/automation-slots";
import { openedResource, openingResource } from "../automation/opened-session";
import { creationTime } from "../automation/same-session";
import { clearsTypedLine, typedIn, whyNotFree } from "../automation/session-pool";
import { AppException } from "../common/app-exception";
import type { HostView } from "../hosts/host-view";
import { shown, type HostInReach, type HostSkipReason, type PickCandidate } from "./pick-look";
import type { WorkflowRun, WorkflowStep } from "./workflow.entity";

/**
 * `session.pick` with `open`: where no session is free it opens one, and then takes that one as it takes any other.
 *
 * ⚠ OPENING IS NOT WAITED FOR IN THE STEP. One worker does the steps of every run, and a host has 15 seconds to answer: the step
 * writes down what it is about to open, sends it, and waits as it does for a free session.
 *
 * ⚠ THE HOST'S REPORT DECIDES, NOT THE ANSWER. An answer can be lost, and the server can stop before it comes. The name is made
 * from the step, so the session is found by it, and a host refuses a second one of that name (`SESSION_EXISTS`).
 */

/** What a run may do to the sessions of a host itself: open one, and end one it opened. Both as its owner, with the owner's rights. */
export interface RunSessions {
  open(owner: SessionOwner, hostId: string, name: string): Promise<{ sessionId: string }>;
  /** Refused with `SESSION_TYPED` when somebody typed in it, where the host's agent looks at that as it ends it. */
  end(owner: SessionOwner, hostId: string, sessionId: string): Promise<void>;
  /** Asks the host for a report and waits a few seconds for it; false when none came. */
  report(hostId: string): Promise<boolean>;
}

export interface SessionOwner {
  userId: string;
  userName: string | null;
  scopeId: string;
}

export const ownerOf = (run: Pick<WorkflowRun, "ownerId" | "ownerName" | "organizationId">): SessionOwner => ({ userId: run.ownerId, userName: run.ownerName, scopeId: run.organizationId });

/** A session a waiting pick has asked a host for. Types, not interfaces: they are kept as plain JSON in the step's output. */
export type Opening = { hostId: string; hostLabel: string; name: string; at: string };
/** A host where opening failed lately, and what it said. */
export type OpenFailure = { hostId: string; code: string; at: string };
type OpenState = { opening?: Opening; openFailed?: OpenFailure[]; openTries?: number };

/** How long after it was asked for a session may still turn up: the answer's 15 s, and the report after it. */
export const OPEN_SETTLE_MS = 30_000;
/** How long a new shell has to come to its prompt. */
const OPEN_READY_MS = 90_000;
/** How long a host is left alone after it opened none. */
export const OPEN_AGAIN_MS = 2 * 60_000;
/** How long one opening keeps the others off its host when nobody renews it. */
const OPENING_TTL_MS = 3 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** How long an opened session is remembered after a report last had it (`keepOpened`): a host that never comes back takes no place for ever. */
const OPENED_TTL_MS = 30 * DAY_MS;

interface OpenedBy {
  slots: AutomationSlots;
  audit(entry: AuditEntry): void;
}

const openedEntry = (run: WorkflowRun, step: Pick<WorkflowStep, "nodeId">, hostId: string, name: string, sessionKey: string | null, code: string | null): AuditEntry => ({
  action: "workflow.session.opened", actorId: run.ownerId, actorName: run.ownerName, targetType: "host", targetId: hostId,
  metadata: { runId: run.id, workflowId: run.workflowId, nodeId: step.nodeId, backend: "native", name, sessionKey, code },
});

/**
 * The session `name` is there, by this key: its row has it from now on, and the audit log its one entry. ⚠ WHOEVER GIVES THE ROW ITS KEY
 * WRITES THE ENTRY, be it the host's answer, the step that finds the session after a restart lost that answer, or what ends it.
 */
export async function noteOpened({ slots, audit }: OpenedBy, run: WorkflowRun, step: Pick<WorkflowStep, "id" | "nodeId">, hostId: string, name: string, sessionKey: string): Promise<void> {
  if (await slots.rename(openedResource(step.id, name), openedResource(step.id, name, sessionKey))) audit(openedEntry(run, step, hostId, name, sessionKey, null));
}

export const openingHolder = (stepId: string): string => uuidOf(`opening:${stepId}`);

/** The same for the same try of the same step on the same host, whichever process asks; within the 32 letters a host takes. */
const nameOf = (step: Pick<WorkflowStep, "id" | "attempt">, hostId: string, tries: number): string =>
  `flow-${createHash("sha256").update(`${step.id}:${step.attempt}:${hostId}:${tries}`).digest("hex").slice(0, 16)}`;

function stateOf(output: WorkflowStep["output"]): OpenState {
  const { opening, openFailed, openTries } = (output ?? {}) as OpenState;
  return { ...(opening ? { opening } : {}), ...(openFailed ? { openFailed } : {}), ...(openTries ? { openTries } : {}) };
}

/**
 * Keeps a row for the session `name` of `step` (`opened-session.ts`): it is there before the session is, until that was ended or left to
 * somebody (`session-close.ts`). One that is there already stays as it is. With `limit` it is written only while the workflow may have
 * one more on the host, and is refused with `SESSION_HOST_LIMIT` otherwise.
 */
export async function rememberOpened(slots: AutomationSlots, run: Pick<WorkflowRun, "id" | "organizationId" | "ownerId">, { stepId, hostId, name, sessionKey }: { stepId: string; hostId: string; name: string; sessionKey: string | null }, now: number, limit?: PickLimit): Promise<void> {
  await slots.claim([{ resource: openedResource(stepId, name, sessionKey), organizationId: run.organizationId, hostId, kind: "flow", holderId: uuidOf(openedResource(stepId, name)), ownerId: run.ownerId, runId: run.id, expiresAt: new Date(now + OPENED_TTL_MS) }], limit);
}

/** The session of `row` is there: it is remembered for as long again. Written once a day, not with every look. */
export async function keepOpened(slots: AutomationSlots, row: Pick<AutomationSlot, "holderId" | "expiresAt">, now: number): Promise<void> {
  if (openedKeptLately(row, now)) return;
  await slots.extend(row.holderId, new Date(now + OPENED_TTL_MS));
}
export const openedKeptLately = ({ expiresAt }: Pick<AutomationSlot, "expiresAt">, now: number): boolean => expiresAt.getTime() - now > OPENED_TTL_MS - DAY_MS;

/** Why no session can be opened on a host nothing was taken on; null when one can. `load`: whether its load keeps an AI CLI from starting. */
export function whyNotOpen(host: HostInReach, state: { failed: readonly OpenFailure[]; now: number; coresOf: (hostId: string) => number | null }): HostSkipReason | null {
  const { view, reason } = host;
  // ⚠ `keep-free` IS NO REASON HERE: a new session takes none of those it leaves to people.
  if (reason !== null && reason !== "no-session" && reason !== "keep-free") return reason;
  const { terminal, resource } = view;
  if (terminal?.nativeSessions !== true || terminal.screenProtocol !== 1 || terminal.dispatch !== true || !clearsTypedLine(view)) return "open-unsupported";
  if (state.failed.some((one) => one.hostId === view.id && state.now - Date.parse(one.at) < OPEN_AGAIN_MS)) return "open-failed";
  if (aiStartBlocked({ load1: resource?.load1 ?? null, cores: state.coresOf(view.id), cpuPct: resource?.cpuPct ?? null, memPct: resource?.memPct ?? null })) return "busy";
  return null;
}

export interface OpenerDeps {
  sessions: RunSessions;
  slots: AutomationSlots;
  steps: Repository<WorkflowStep>;
  hosts: { getView(organizationId: string, id: string): Promise<HostView>; heartbeatReceivedAt(hostId: string): number | null };
  /** Whether automated input may go into a session nobody decided for. */
  inputByDefault(organizationId: string): Promise<boolean>;
  coresOf(hostId: string): number | null;
  /** Of these hosts, those whose credentials are not all there, and why (`HostCredentialDeliveries.notReady`). Absent: none has any. */
  credentialsNotReady?(organizationId: string, hostIds: readonly string[]): Promise<ReadonlyMap<string, "CREDENTIALS_PENDING" | "CREDENTIALS_FAILED">>;
  audit(entry: AuditEntry): void;
  wake(stepId: string): Promise<void>;
  now(): number;
}

/** What became of the session a step asked for. `state`: what the step keeps of it while it waits. */
export type Opened =
  | { kind: "none" | "wait"; state: OpenState }
  | { kind: "ready"; candidate: PickCandidate; state: OpenState };

export class SessionOpener {
  /** What this process's own requests came to, by name: the id of what was opened, or the refusal. ⚠ A SHORTCUT ONLY: a restart loses them. */
  private readonly answers = new Map<string, { sessionId: string } | { code: string }>();

  constructor(private readonly deps: OpenerDeps) {}

  /** The hosts of `reach` where one could be opened now, in its order. A host that cannot is told to `refuse`. */
  async hosts(organizationId: string, reach: readonly HostInReach[], step: Pick<WorkflowStep, "output"> | null, account: (hostId: string) => string | null, refuse?: (hostId: string, reason: HostSkipReason) => void): Promise<HostInReach[]> {
    const allowed = await this.deps.inputByDefault(organizationId);
    const found: HostInReach[] = [];
    // Asked once, and only when some host is good for a new session otherwise.
    let notReady: ReadonlyMap<string, HostSkipReason> | null = null;
    for (const host of reach) {
      const why = whyNotOpen(host, { failed: stateOf(step?.output ?? null).openFailed ?? [], now: this.deps.now(), coresOf: (id) => this.deps.coresOf(id) });
      const resource = why === null ? account(host.view.id) : null;
      // ⚠ ASKED BEFORE, NOT AFTER: a session opened where another run drives the account would only be ended again.
      let reason: HostSkipReason | null = why ?? (!allowed ? "open-off" : resource !== null && !(await this.deps.slots.anyFree([resource])) ? "account-busy" : null);
      if (reason === null && this.deps.credentialsNotReady) {
        notReady ??= await this.deps.credentialsNotReady(organizationId, reach.map(({ view }) => view.id));
        reason = notReady.get(host.view.id) ?? null;
      }
      if (reason === null) found.push(host);
      else refuse?.(host.view.id, reason);
    }
    return found;
  }

  /** The names of what this step asked for or would ask for on these hosts: they take no place from the step itself. */
  own(step: Pick<WorkflowStep, "id" | "attempt" | "output">, hostIds: readonly string[]): string[] {
    const { opening, openTries = 0 } = stateOf(step.output);
    return [...(opening ? [opening.name] : []), ...hostIds.map((hostId) => nameOf(step, hostId, openTries))];
  }

  /** How the session this step asked for stands. */
  async look(run: WorkflowRun, step: WorkflowStep): Promise<Opened> {
    const { opening, ...state } = stateOf(step.output);
    if (!opening) return { kind: "none", state };
    const answer = this.answers.get(opening.name);
    if (answer && "code" in answer) return { kind: "none", state: await this.gaveUp(step, opening, answer.code) };
    const waits: Opened = { kind: "wait", state: { ...state, opening } };
    const asked = Date.parse(opening.at);
    const now = this.deps.now();
    await this.deps.slots.extend(openingHolder(step.id), new Date(now + OPENING_TTL_MS));
    const view = await this.deps.hosts.getView(run.organizationId, opening.hostId).catch(() => null);
    if (!view) return waits;
    const session = view.sessions.find((one) => one.backend === "native" && (answer ? one.sessionId === answer.sessionId : one.name === opening.name));
    if (!session?.sessionId) {
      // ⚠ NOT THERE IS SAID BY A REPORT FROM AFTER IT COULD HAVE COME. Before that nothing is known, and a second one is not asked for.
      const reported = this.deps.hosts.heartbeatReceivedAt(opening.hostId);
      if (reported === null || reported < asked + OPEN_SETTLE_MS) return waits;
      this.forget(opening.name);
      await this.deps.slots.release(openingHolder(step.id));
      // The same name again: had it been made after all, the host refuses the second.
      return { kind: "none", state };
    }
    const sessionKey = session.sessionId;
    // ⚠ BEFORE IT IS TAKEN: by its key it is known to be the one that the lease is on, and is not counted beside it.
    await noteOpened(this.deps, run, step, view.id, opening.name, sessionKey);
    if (whyNotFree(view, session, { want: "shell", held: false, opened: sessionKey }) === null) {
      return { kind: "ready", state, candidate: { hostId: view.id, hostLabel: view.label, backend: "native", sessionKey, name: opening.name, createdAt: creationTime(session) } };
    }
    if (!typedIn(session) && now - asked < OPEN_READY_MS) return waits;
    return { kind: "none", state: await this.gaveUp(step, opening, typedIn(session) ? "SESSION_IN_USE" : "SESSION_NOT_READY") };
  }

  /**
   * Asks `host` for a session for `step`; null when another opening is under way there or the workflow has its number of sessions.
   * What it returns is on the step's row already. `ai`: whose place it keeps for the step until the session is there, so that no other
   * run takes it meanwhile; `ai-busy` when every one is taken.
   */
  async begin(run: WorkflowRun, step: WorkflowStep, { view }: HostInReach, limit: PickLimit, output: Record<string, unknown>, ai?: AiPlace): Promise<Opening | "ai-busy" | null> {
    const { slots, sessions } = this.deps;
    const now = this.deps.now();
    const holderId = openingHolder(step.id);
    const claim = { organizationId: run.organizationId, hostId: view.id, kind: "flow" as const, ownerId: run.ownerId, runId: run.id };
    try {
      if (!(await slots.claim([{ ...claim, resource: openingResource(view.id), holderId, expiresAt: new Date(now + OPENING_TTL_MS) }], undefined, ai && { ...ai, instead: holderId }))) return null;
    } catch (error: unknown) {
      if (error instanceof AppException && error.code === "AI_BUSY") return "ai-busy";
      throw error;
    }
    const { openTries = 0 } = stateOf(step.output);
    const name = nameOf(step, view.id, openTries);
    const opening: Opening = { hostId: view.id, hostLabel: shown(view.label), name, at: new Date(now).toISOString() };
    // ⚠ BOTH WRITTEN BEFORE ANYTHING IS SENT: what looks for the session after a restart, and what ends it when nobody takes it.
    // ⚠ THE FIRST TAKES ITS PLACE AS IT IS WRITTEN: the places are counted in the same transaction, whatever was free as the hosts were read.
    try {
      await rememberOpened(slots, run, { stepId: step.id, hostId: view.id, name, sessionKey: null }, now, { ...limit, own: [name] });
    } catch (error: unknown) {
      await slots.release(holderId);
      if (error instanceof AppException && error.code === "SESSION_HOST_LIMIT") return null;
      throw error;
    }
    const written = await this.deps.steps.update({ id: step.id, status: "running" }, { output: { ...output, opening } as never });
    if (!written.affected) {
      await slots.release(holderId);
      return null;
    }
    // Those of steps that ended before they looked.
    if (this.answers.size > 1_000) this.answers.clear();
    void sessions.open(ownerOf(run), view.id, name)
      .then(({ sessionId }) => {
        this.answers.set(name, { sessionId });
        return noteOpened(this.deps, run, step, view.id, name, sessionId);
      }, (error: unknown) => {
        const code = error instanceof AppException ? error.code : "OPEN_FAILED";
        if (!MAY_BE_THERE.has(code)) this.answers.set(name, { code });
        this.deps.audit(openedEntry(run, step, view.id, name, null, code));
      })
      .then(() => sessions.report(view.id))
      .then(() => this.deps.wake(step.id))
      // The host's next report wakes the step too.
      .catch(() => undefined);
    return opening;
  }

  /** The step holds the session it opened: the next one may open on that host. */
  async taken(step: Pick<WorkflowStep, "id">, name: string): Promise<void> {
    this.forget(name);
    await this.deps.slots.release(openingHolder(step.id));
  }

  /** The step ends without looking for the session it asked for, if it did. */
  async letGo(step: Pick<WorkflowStep, "id" | "output">): Promise<void> {
    const { opening } = stateOf(step.output);
    if (opening) await this.taken(step, opening.name);
  }

  /** The step goes on without the session it asked for. Its row stays, which ends it (`session-close.ts`). */
  async gaveUp(step: WorkflowStep, opening: Opening, code: string): Promise<OpenState> {
    await this.taken(step, opening.name);
    const { openFailed = [], openTries = 0 } = stateOf(step.output);
    const now = this.deps.now();
    const recent = openFailed.filter((one) => one.hostId !== opening.hostId && now - Date.parse(one.at) < OPEN_AGAIN_MS);
    // ⚠ ANOTHER NAME FROM NOW ON: under the old one it would take back what it has just given up.
    return { openTries: openTries + 1, openFailed: [...recent, { hostId: opening.hostId, code, at: new Date(now).toISOString() }] };
  }

  private forget(name: string): void {
    this.answers.delete(name);
  }
}

/** The codes after which the session may be there all the same. */
const MAY_BE_THERE: ReadonlySet<string> = new Set(["TERMINAL_TIMEOUT", "HOST_OFFLINE", "SESSION_EXISTS", "OPEN_FAILED"]);
