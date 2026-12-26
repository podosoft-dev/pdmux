import { randomUUID } from "node:crypto";
import { MoreThanOrEqual, In, LessThan, type EntityManager, type FindOptionsWhere, type Repository } from "typeorm";

import { asksBeforeNothing } from "@pdmux/core";
import { FOLDER_TRUST_DECLARES, FOLDER_TRUST_WHY, type AgentDownstream, type AgentTerminalAbility, type DispatchResult, type FolderTrustDeclare, type FolderTrustWhy, type MuxActivity, type MuxSession } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import { viewClock, type HostClock } from "../hosts/host-clock";
import type { Host } from "../hosts/host.entity";
import type { HostView } from "../hosts/host-view";
import { answerAskIdOf, answersAsk } from "./person-answer-pass";
import { ProductLogger } from "../logging/product-logger";
import { AGENT_TOO_OLD, agentAtLeast, agentTooOldMessage, dispatchFloor, sentPermissionMode } from "../workflows/agent-floor";
import type { AutomationEnabled } from "./automation-enabled";
import type { AutomationSlot } from "./automation-slot.entity";
import { type AiPlace, type SlotClaim, aiStartResource, leaseResource, sessionResource, type AutomationSlots, type PickLimit } from "./automation-slots";
import { CLEARED_ROW, HELD_CODES, INLET_ROW, NOT_INLET_ROW, TAKEN_BACK, UNCLEARED_ROW, clearedRequest, inletKept, isInlet, isTyped, typedCode, typedEnd, unclearedRequest, type OutgoingGo, type OutgoingLook, type OutgoingPort } from "./inlet";
import { interventionBasis, interventionMessage, type InterventionBasis } from "./intervention";
import { isNoteLine, isNoteNudge } from "./note-line";
import { OffLife } from "./off-life";
import { submittedByPdmux } from "./own-prompt";
import { SESSION_NOT_FOUND, anotherSession, creationTime } from "./same-session";
import type { SessionAutomationChoice } from "./session-automation-choice.entity";
import type { SessionAutomation } from "./session-automation.entity";
import type { DispatchRequest, DispatchStatus, SessionDispatch } from "./session-dispatch.entity";
import { SessionSwitches, type SwitchCaller, type SwitchRef, type SwitchSource, type SwitchState } from "./session-switches";
import { assertStorable, cutText, wellFormed } from "../common/text-cut";

/** The queue every dispatch goes through, so order and load are decided in one place. */
export const DISPATCH_JOB = "pdmux.session.dispatch";
/** The minute schedule that recovers what a lost process or a missed wakeup left behind. */
export const DISPATCH_SWEEP_JOB = "pdmux.session.dispatch-sweep";

/** A queued dispatch nobody could run for this long is given up rather than sent late. */
export const QUEUE_TTL_MS = 10 * 60_000;
/** A chat message waits for the AI's turn to end, which can take longer. */
export const INLET_TTL_MS = 60 * 60_000;
/** A queued row not woken for this long (longer than the longest back-off) is woken by the sweeper. */
const MISSED_WAKEUP_MS = 45_000;
/** The host could not be read just before a send: nothing was sent, and the row ends failed. */
const HOST_READ_FAILED = "HOST_READ_FAILED";
/** Kept for the history view and the audit trail, then pruned. */
const RETENTION_MS = 30 * 24 * 60 * 60_000;
/** Past the agent's own deadline, so its answer wins the race. */
export const SERVER_GRACE_MS = 5_000;
/** How long the agent may take over a request that names no time of its own. */
export const DISPATCH_TIMEOUT_MS = 60_000;
/** The slot outlives the server's wait, so a slot is never free while its answer may still come. */
const SLOT_GRACE_MS = 30_000;
const LEASE_DEFAULT_MS = 30 * 60_000;
const LEASE_MAX_MS = 4 * 60 * 60_000;
/** How long the hold around ending a session lasts at most, should this process stop in the middle of it. */
const END_HOLD_MS = 60_000;

/**
 * `keys` answers what an AI CLI asks by pressing keys; `interrupt` stops its turn. Both
 * need an agent at `AGENT_FLOOR.dispatchKeys` (`agent-floor.ts`).
 */
export type DispatchAction = "send" | "start" | "screen" | "keys" | "interrupt";
export type DispatchBackend = "native" | "tmux";

export interface DispatchTarget {
  backend: DispatchBackend;
  /** The native session's UUID, or the tmux session's id (`$3`). */
  sessionKey: string;
}

export interface DispatchCaller {
  id: string;
  name: string;
  /** `flow` is a workflow step acting as its owner; `note` is pdmux waking a session for its notes (`notes/note-wake.ts`). */
  via: DispatchVia;
}

export type DispatchVia = "web" | "mcp" | "flow" | "note";

/**
 * A lease holds a session's INPUT for one workflow or tool. Reading the screen types nothing,
 * and the pane already shows that screen to any person with the session open, so a read is
 * not refused for a lease (nor does it count as stepping in). Without this, an approval that
 * asks someone to answer the AI could be decided over MCP only blind: the run holds the lease
 * exactly while it waits for that answer.
 */
function readsOnly(action: DispatchAction): { lease: boolean } {
  return { lease: action !== "screen" };
}

export interface DispatchSubmit {
  organizationId: string;
  hostId: string;
  target: DispatchTarget;
  action: DispatchAction;
  request: DispatchRequest;
  caller: DispatchCaller;
  leaseId?: string | null;
  /** A person signed in through the browser, not a key: their keys may answer the CLI's question under a lease (`answerAskIdOf`). */
  personAnswer?: boolean;
  /** A person signed in through the browser asks the session to read its notes: passes the session's own switch alone (`isNoteNudge`). */
  noteNudge?: boolean;
  /**
   * When the session this is meant for was created, where the caller chose it before now: a run's `session.pick`, the report a
   * wake was read from. Left out or null, it is the one the lease holds, or else the one the host's last report names (`createdAtOf`).
   */
  sessionCreatedAt?: number | null;
  /**
   * The row's id, when the caller recorded it first. A workflow step writes the id
   * into its own row before submitting, so a process that dies in between leaves an
   * id with no dispatch behind it, which reads as "never sent" rather than "maybe".
   */
  id?: string;
}

/** What a caller is told about one dispatch. The text is never part of it. */
export interface DispatchView {
  id: string;
  hostId: string;
  backend: DispatchBackend;
  sessionKey: string;
  action: DispatchAction;
  status: DispatchStatus;
  code: string | null;
  message: string | null;
  textBytes: number;
  attempts: number;
  activity: MuxActivity | null;
  lines: string[];
  via: DispatchVia;
  requestedByName: string;
  createdAt: string;
  sentAt: string | null;
  finishedAt: string | null;
}

/** What a workflow run shows on the session it holds: its chip and the tags it set. */
export interface RunHoldView {
  runId: string;
  /** The run's subject (an issue key), or its workflow's name when it has no subject. */
  label: string;
  /** Whether `label` is the run's subject (true) or the workflow's name. */
  subject: boolean;
  tags: string[];
  /** Present (true) only for a dry run: its hold is real, so its chip shows, marked as a rehearsal. */
  dryRun?: true;
}

/** The chip text of runs: their subjects, else their workflows' names. Runs that are gone are absent. */
export type RunChipResolver = (runIds: string[]) => Promise<Map<string, { label: string; subject: boolean; dryRun?: boolean }>>;

/** What a lease takes with the session, in one transaction, and gives back with it: the slot of an account (`accountResource`), and an AI's place (`AI_BUSY`). */
export interface LeaseAlong {
  account?: string | null;
  ai?: AiPlace;
  /** Taken to end the session, which types nothing (`assertMayEnd`). */
  manage?: boolean;
}

export interface LeaseView {
  leaseId: string;
  hostId: string;
  backend: DispatchBackend;
  sessionKey: string;
  expiresAt: string;
  intervenedAt: string | null;
  /** What that typing was (`intervention.ts`); null while none stands, or from an older agent. */
  intervenedBy: InterventionBasis | null;
  /** Only on a lease a workflow run holds. */
  run?: RunHoldView;
}

/** A person's input stopped a lease: which lease, on which session, and what the input was. */
export interface LeaseIntervention {
  slot: AutomationSlot;
  target: DispatchTarget & { hostId: string };
  by: InterventionBasis | null;
}

/**
 * What became of an acknowledgement. Not acknowledged: `none` stands, the lease records typing `later` than what was
 * seen (named, so a person can be asked again), or the lease is `gone`.
 */
export type AcknowledgeAnswer =
  | { acknowledged: true }
  | { acknowledged: false; reason: "none" }
  | { acknowledged: false; reason: "gone" }
  | { acknowledged: false; reason: "later"; intervenedAt: string; intervenedBy: InterventionBasis | null };

/** When the session of the lease `leaseId` was created, as its host said it first while the run `runId` held it. */
export interface LeaseTime {
  leaseId: string;
  runId: string;
  createdAt: number;
}

/** What a session's card says about automation. */
export interface SessionAutomationView {
  /** As it holds now: what somebody chose for the session, or the organization's default (`enabledFrom`). */
  enabled: boolean;
  enabledFrom: SwitchSource;
  /** Whether a note from another session or a run wakes this one (`notes/note-wake.ts`). Never true while `enabled` is false. */
  wakeOnNotes: boolean;
  wakeOnNotesFrom: SwitchSource;
  lease: LeaseView | null;
  /** The dispatch in flight or waiting, if any. */
  pending: { id: string; action: DispatchAction; status: DispatchStatus } | null;
}

export interface DispatchQueue {
  enqueue(name: string, payload: unknown, options?: { delayMs?: number }): Promise<unknown>;
}

export interface DispatchTransport {
  connectedSince?(hostId: string): number | null;
  isConnected(hostId: string): boolean;
  /** Whether what the connected agent can do is known (`AgentRegistryService.isReady`). */
  isReady(hostId: string): boolean;
  terminalAbility(hostId: string): AgentTerminalAbility;
  sendToHost(hostId: string, frame: AgentDownstream): boolean;
}

/**
 * Whether a refusal is of a host whose agent has just connected and not yet said what it can do. `HOST_OFFLINE` like any
 * host that is away, and over within a moment: a workflow step looks again instead of counting an attempt.
 */
export function agentConnecting(error: AppException): boolean {
  return error.code === "HOST_OFFLINE" && (error.details as { connecting?: unknown } | undefined)?.connecting === true;
}

export interface DispatchHosts {
  get(organizationId: string, id: string, native?: boolean): Promise<Host>;
  /** The live view, for the question the session's CLI asks now (`muxActivity.ask`). Without it no answer passes a lease. */
  getView?(organizationId: string, id: string): Promise<Pick<HostView, "sessions">>;
}

export interface DispatchRepositories {
  dispatches: Repository<SessionDispatch>;
  /** What somebody chose for a session (`session-switches.ts`). */
  choices: Repository<SessionAutomationChoice>;
  /** The permissions of 0.27.0 and older: never read, only taken away. */
  automations: Repository<SessionAutomation>;
}

/** Why a request about a session's notes no longer goes out; it closes as `expired` with nothing typed. */
export interface NoteHold {
  code: string;
  message: string;
}

/** The last look at such a request, just before it goes to the agent: null sends it (`SessionDispatchService.setNoteLook`). */
export type NoteLook = (row: SessionDispatch) => Promise<NoteHold | null>;

/** A workflow's request that a pause kept from the agent closes with one of these: its step sends it anew after the pause (`keptByPause`). */
export interface PauseHold {
  code: "RUN_PAUSED" | "AUTOMATION_PAUSED";
  message: string;
}
/** ⚠ THE REQUEST'S, NEVER ITS STEP'S: the step lets go of such a request and shows none of this. */
export const RUN_PAUSED: PauseHold = { code: "RUN_PAUSED", message: "The run was paused before this was sent" };
export const FLEET_PAUSED: PauseHold = { code: "AUTOMATION_PAUSED", message: "Automated input was paused before this was sent" };

/** Whether the run a request came from is paused, read as its turn in the queue comes (`SessionDispatchService.setRunLook`): null sends it. */
export type RunLook = (row: SessionDispatch) => Promise<PauseHold | null>;

/** Whether a request ended because of a pause, before the agent had it: nothing of it was typed or pressed. */
export function keptByPause(row: Pick<SessionDispatch, "status" | "code">): boolean {
  return (row.status === "expired" || row.status === "refused") && (row.code === RUN_PAUSED.code || row.code === FLEET_PAUSED.code);
}

type Outcome = "done" | "refused" | "failed" | "needs-attention" | "retry";

/** An agent's result, or this process's own verdict, which never accepted anything. */
type AcceptedFields = "bypassWarningAccepted" | "folderTrustAccepted" | "folderTrustDeclares" | "folderTrustFolder" | "folderTrustWhy" | "bypassWarningWouldAccept";
type SettledResult = Omit<DispatchResult, AcceptedFields> & Partial<Pick<DispatchResult, AcceptedFields>>;

/** What a start's agent accepted before it answered; nothing for any other dispatch. */
interface StartAccepted {
  bypassWarningAccepted: boolean;
  folderTrustAccepted: boolean;
  /** Why the start left the folder-trust question to a person (`folderTrustDeclares`); null when it did not. */
  folderTrustDeclares: FolderTrustDeclare[] | null;
  /** The folder it judged, links resolved (`folderTrustFolder`); null when its agent did not say. */
  folderTrustFolder: string | null;
  /** Why it left the question when the words do not say it (`knownWhy`). */
  folderTrustWhy: FolderTrustWhy | "other" | null;
  /** A dry run's start saw the bypass warning a start with the consent would accept. */
  bypassWarningWouldAccept: boolean;
}

const NOTHING_ACCEPTED: StartAccepted = {
  bypassWarningAccepted: false,
  folderTrustAccepted: false,
  folderTrustDeclares: null,
  folderTrustFolder: null,
  folderTrustWhy: null,
  bypassWarningWouldAccept: false,
};

/**
 * The word of `folderTrustWhy` as this server keeps it: one it knows, `other` for one a newer
 * agent adds (the start still left the question to a person; the page says so with no cause,
 * and never shows the word), or null when none came.
 */
export function knownWhy(word: string | undefined): FolderTrustWhy | "other" | null {
  if (word === undefined) return null;
  return (FOLDER_TRUST_WHY as readonly string[]).includes(word) ? (word as FolderTrustWhy) : "other";
}

/**
 * The words of `folderTrustDeclares` this server knows, in the contract's order, or null when
 * none. A word a newer agent adds is dropped here rather than stored or shown.
 */
export function knownDeclares(words: readonly string[] | undefined): FolderTrustDeclare[] | null {
  const known = FOLDER_TRUST_DECLARES.filter((word) => words?.includes(word));
  return known.length > 0 ? known : null;
}

/** How soon a chat message goes again that the agent, or its session, had no place for. */
const BUSY_RETRY_MS = 1_000;
/** Nothing reached the session, and trying again later may work. */
const RETRY_CODES = new Set(["HOST_OFFLINE", "AGENT_BUSY", "SESSION_BUSY", "INLET_LATER", "INLET_GONE"]);

/**
 * Text may have reached the session, or a program is now asking a person something.
 * Sending again could submit a prompt twice, so a person decides.
 */
const ATTENTION_CODES = new Set([
  "PASTE_UNCONFIRMED",
  "SUBMIT_UNCONFIRMED",
  "DISPATCH_TIMEOUT",
  "DISPATCH_FAILED",
  "START_TIMEOUT",
  "START_WAITING",
  "AGENT_SILENT",
  "AGENT_DISCONNECTED",
  "INLET_UNSURE",
]);

/**
 * The agent pressed the keys but could not confirm the intended answer (`KEYS_NO_EFFECT`),
 * the keys answered the question before the text could be typed (`KEYS_TEXT_UNWRITTEN`: the
 * keys stay pressed, the text was never written), or a `busyOnly` stop key refused a
 * question the CLI opened as it went in (`QUESTION_REFUSED`: the key is in, the question gone).
 */
const NO_EFFECT_CODES = new Set(["KEYS_NO_EFFECT", "INTERRUPT_NO_EFFECT", "KEYS_TEXT_UNWRITTEN", "QUESTION_REFUSED"]);

/** What a result code means for the row. Exported for the spec that pins the table. */
export function outcomeOf(action: DispatchAction, code: string): Outcome {
  if (code === "ok") return "done";
  if (RETRY_CODES.has(code)) return "retry";
  if (ATTENTION_CODES.has(code)) {
    // A screen read types nothing, so an unanswered one is simply a failure.
    return action === "screen" ? "failed" : "needs-attention";
  }
  if (code === "START_FAILED") return "failed";
  // Keys were pressed: not "nothing was written", so not safe to repeat.
  if (NO_EFFECT_CODES.has(code)) return "failed";
  // The session ended, or became another one under its number, and it can be after text went in: before the first key the
  // agent says `SESSION_MAY_BE_ANOTHER`.
  if (code === SESSION_NOT_FOUND) return "failed";
  return "refused";
}

const FINAL: readonly DispatchStatus[] = ["done", "refused", "failed", "needs-attention", "expired"];

export function isFinal(status: DispatchStatus): boolean {
  return FINAL.includes(status);
}

/**
 * Automated input into sessions: the switches, the queue, the slots, the leases.
 *
 * ⚠ EVERY REQUEST IS A ROW FIRST AND A JOB SECOND. The row is written `queued` before
 * anything is sent and the job carries only its id, so a lost job is recovered by the
 * sweeper and a lost answer is never resent: a `sent` row whose answer does not come
 * becomes `needs-attention`, because nobody can tell whether the text went in.
 *
 * ⚠ THE JOB DOES NOT WAIT FOR THE AGENT. It takes the slots, marks the row `sent`,
 * writes the frame and returns; the answer settles the row when it arrives. A handler
 * that waited would hold the queue's single worker for a minute per prompt, and one
 * slow session would delay every other host's.
 *
 * Single API replica: the agent sockets and the timers live in this process. A second
 * replica would need the job to run where the host's socket is.
 */
export class SessionDispatchService {
  private readonly logger = new ProductLogger(SessionDispatchService.name);
  /**
   * ⚠ A DROPPED SOCKET DOES NOT SETTLE ANYTHING. The agent finishes the dispatch it
   * is running and answers on the connection it has by then, which after a quick
   * reconnect is a new one; deciding at the drop would turn that answer into a
   * `needs-attention` for nothing. Only the deadline decides.
   */
  private readonly timers = new Map<string, { hostId: string; timer: ReturnType<typeof setTimeout> }>();
  private readonly waiters = new Map<string, Set<(row: SessionDispatch) => void>>();
  private changed: (hostId: string) => void = () => undefined;
  private readonly outcomes: Array<(row: SessionDispatch) => void> = [];
  private readonly interventions: Array<(event: LeaseIntervention) => void> = [];
  private runChips: RunChipResolver | null = null;
  private chatActive: ((id: string) => Promise<boolean>) | null = null;

  setChatActive(check: (id: string) => Promise<boolean>): void {
    this.chatActive = check;
  }

  private outgoing: OutgoingPort | null = null;

  /** Who judges a chat message when its turn comes, and is told what becomes of it. ⚠ WITHOUT IT NONE GOES OUT. */
  setOutgoing(port: OutgoingPort): void {
    this.outgoing = port;
  }

  private noteLook: NoteLook | null = null;
  private runLook: RunLook | null = null;
  private leaseTime: ((told: LeaseTime) => Promise<void>) | null = null;
  private readonly switchStore: SessionSwitches;
  /** The tmux sessions each host's last report listed, with when tmux made them (`creationTime`). Missing until the first one after a start. */
  private readonly tmuxListed = new Map<string, ReadonlyMap<string, number | null>>();
  private readonly offLife: OffLife;

  constructor(
    private readonly repos: DispatchRepositories,
    private readonly slots: AutomationSlots,
    private readonly hosts: DispatchHosts,
    private readonly settings: Pick<FleetSettingsService, "resolve">,
    private readonly transport: DispatchTransport,
    private readonly queue: DispatchQueue,
    private readonly enabled: AutomationEnabled,
    private readonly now: () => number = Date.now,
  ) {
    this.switchStore = new SessionSwitches(repos.choices, repos.automations, settings, now);
    this.offLife = new OffLife(now);
  }

  /** How a run's chip is worded (`RunChipResolver`); without it a session shows no run chip. */
  setRunChips(resolver: RunChipResolver): void {
    this.runChips = resolver;
  }

  /** Who judges a request about a session's notes once more when it goes out. ⚠ WITHOUT IT NONE GOES OUT. */
  setNoteLook(look: NoteLook): void {
    this.noteLook = look;
  }

  /** Who tells whether a workflow's request may still go out when its turn comes (`RunLook`). */
  setRunLook(look: RunLook): void {
    this.runLook = look;
  }

  /** Told when a host's automation state changes, so dashboards re-read it. */
  onChange(listener: (hostId: string) => void): void {
    this.changed = listener;
  }

  /** Told when a dispatch reaches an outcome: the audit trail, the workflow step that sent it. */
  onOutcome(listener: (row: SessionDispatch) => void): void {
    this.outcomes.push(listener);
  }

  /** Told when a person's input stops a lease that was taking dispatches: the audit trail. */
  onIntervened(listener: (event: LeaseIntervention) => void): void {
    this.interventions.push(listener);
  }

  /** Told when a host first says when the session of a run's lease was created, and waited for: what fails is told again with the next report. */
  onLeaseTime(listener: (told: LeaseTime) => Promise<void>): void {
    this.leaseTime = listener;
  }

  // ---------------------------------------------------------------- the two switches

  async isEnabled(organizationId: string, hostId: string, target: DispatchTarget): Promise<boolean> {
    return (await this.switches(organizationId, hostId, target)).enabled;
  }

  /** Turn automated input into one session on or off. Off also ends its lease. */
  async setEnabled(organizationId: string, hostId: string, target: DispatchTarget, enabled: boolean, caller: SwitchCaller): Promise<{ enabled: boolean }> {
    const host = await this.hosts.get(organizationId, hostId, target.backend === "native");
    await this.switchStore.choose(organizationId, { ...target, hostId: host.id }, { enabled }, caller, chosenFor(host, target));
    if (!enabled) {
      const lease = await this.slots.holder(leaseResource(host.id, target.backend, target.sessionKey));
      if (lease) await this.slots.release(lease.holderId);
    }
    this.changed(host.id);
    return { enabled };
  }

  /** Whether a note that waits in the session may wake it. It can be turned on only where automated input may go in. */
  async setWakeOnNotes(organizationId: string, hostId: string, target: DispatchTarget, wakeOnNotes: boolean, caller: SwitchCaller): Promise<void> {
    const host = await this.hosts.get(organizationId, hostId, target.backend === "native");
    if (wakeOnNotes && !(await this.isEnabled(organizationId, hostId, target))) {
      throw new AppException("SESSION_AUTOMATION_OFF", "Automated input is off for this session. Turn it on first; then notes can wake it.", 409);
    }
    await this.switchStore.choose(organizationId, { ...target, hostId }, { wakeOnNotes }, caller, chosenFor(host, target));
    this.changed(hostId);
  }

  /** The two switches of one session as they stand, and where each comes from. */
  switches(organizationId: string, hostId: string, target: DispatchTarget): Promise<SwitchState> {
    return this.switchStore.of(organizationId, { ...target, hostId });
  }

  /**
   * The switches of a host's sessions, or null while nothing at all could be typed there: automated input is off on
   * the server, paused for the organization, refused by the host, or its agent is away. What runs on every report asks
   * this first, so a server that takes no automated input does no more work for it.
   */
  async switchesWhereInputGoes(organizationId: string, hostId: string): Promise<((ref: SwitchRef) => SwitchState) | null> {
    if (!this.transport.isConnected(hostId) || this.transport.terminalAbility(hostId).dispatch !== true) return null;
    if (!(await this.enabled())) return null;
    const settings = await this.settings.resolve(organizationId);
    return settings.automationPaused ? null : this.switchStore.ofHosts(organizationId, [hostId], settings);
  }

  /** The automation state of every session a host reports, for its card; `organizationId` is the one the hosts are in. */
  async describe(organizationId: string, hosts: readonly Pick<HostView, "id" | "sessions">[]): Promise<Map<string, SessionAutomationView>> {
    const out = new Map<string, SessionAutomationView>();
    const hostIds = hosts.map((host) => host.id);
    if (hostIds.length === 0) return out;
    const [switchOf, leases, pending] = await Promise.all([
      this.switchStore.ofHosts(organizationId, hostIds),
      this.slots.forHosts(hostIds, "lease"),
      this.repos.dispatches.find({ where: { hostId: In(hostIds), status: In(["queued", "sent"]) }, order: { createdAt: "ASC" } }),
    ]);
    const view = (hostId: string, backend: DispatchBackend, sessionKey: string): SessionAutomationView => {
      const key = automationKey(hostId, backend, sessionKey);
      const current = out.get(key) ?? { ...switchOf({ hostId, backend, sessionKey }), lease: null, pending: null };
      out.set(key, current);
      return current;
    };
    for (const host of hosts) {
      for (const session of host.sessions) {
        const backend: DispatchBackend = session.backend ?? "tmux";
        const key = sessionKeyOf(session, backend);
        if (key) view(host.id, backend, key);
      }
    }
    const runIds = [...new Set(leases.flatMap((slot) => (slot.runId ? [slot.runId] : [])))];
    const chips = runIds.length > 0 && this.runChips ? await this.runChips(runIds).catch(() => new Map<string, { label: string; subject: boolean; dryRun?: boolean }>()) : new Map<string, { label: string; subject: boolean; dryRun?: boolean }>();
    for (const slot of leases) {
      const parsed = parseSessionResource(slot.resource, "lease");
      if (!parsed) continue;
      const chip = slot.runId ? chips.get(slot.runId) : undefined;
      const run: RunHoldView | undefined = slot.runId && chip ? { runId: slot.runId, label: chip.label, subject: chip.subject, tags: slot.runTags ?? [], ...(chip.dryRun ? { dryRun: true as const } : {}) } : undefined;
      view(slot.hostId, parsed.backend, parsed.sessionKey).lease = leaseView(slot.holderId, slot.hostId, parsed, slot.expiresAt, slot, run);
    }
    for (const row of pending) {
      // A chat message that waits for the AI to finish holds the session for nobody.
      if (row.status === "queued" && isInlet(row)) continue;
      const current = view(row.hostId, row.backend, row.sessionKey);
      // The one in flight wins over one still waiting behind it.
      if (!current.pending || row.status === "sent") current.pending = { id: row.id, action: row.action, status: row.status };
    }
    return out;
  }

  /** The host view extension: each live session's automation block. */
  async decorate(organizationId: string, views: HostView[]): Promise<HostView[]> {
    const described = await this.describe(organizationId, views);
    if (described.size === 0) return views;
    return views.map((view) => ({
      ...view,
      sessions: view.sessions.map((session) => {
        const backend: DispatchBackend = session.backend ?? "tmux";
        const key = sessionKeyOf(session, backend);
        const found = key ? described.get(automationKey(view.id, backend, key)) : undefined;
        if (!found) return session;
        const lease = found.lease
          ? { leaseId: found.lease.leaseId, expiresAt: found.lease.expiresAt, intervenedAt: found.lease.intervenedAt, intervenedBy: found.lease.intervenedBy, ...(found.lease.run ? { run: found.lease.run } : {}) }
          : null;
        return { ...session, automation: { ...found, lease } };
      }),
    }));
  }

  // ---------------------------------------------------------------- requests

  /**
   * When the session that has this key by the host's last report was created; null where the host does not say it. ⚠ THE ONE PLACE THAT READS IT FOR INPUT: whatever else types into a session asks here for the time to send along.
   */
  async createdAtOf(organizationId: string, hostId: string, target: DispatchTarget): Promise<number | null> {
    return reportedCreatedAt(await this.hosts.get(organizationId, hostId, target.backend === "native"), target);
  }

  /**
   * Record a dispatch and queue it. Refuses at once what could never run: automation
   * off, paused, a session it is off for, a lease held by somebody else, an agent
   * that is offline or cannot take automated input.
   *
   * ⚠ WHICH SESSION IT IS FOR IS WRITTEN DOWN HERE, not when it goes out. After a restart of tmux or of the machine the server
   * knows the old sessions for a few seconds more, and their keys are the new ones' already: only the agent can tell, by
   * this time.
   *
   * `along` writes something else in the transaction that stores the row: both are there afterwards, or neither.
   */
  async submit(input: DispatchSubmit, along?: (manager: EntityManager) => Promise<void>): Promise<SessionDispatch> {
    const { answer, nudge } = await this.judge(input);
    const textBytes = Buffer.byteLength(input.request.text ?? "", "utf8");
    const held = input.leaseId ? (await this.slots.byHolder(input.leaseId, "lease"))?.sessionCreatedAt : null;
    const createdAt = input.sessionCreatedAt ?? held ?? (await this.createdAtOf(input.organizationId, input.hostId, input.target));
    const { noteNudge: _asked, sessionCreatedAt: _said, ...request } = inletKept(input.action, noteKept(input.action, consentKept(input.action, input.request, input.caller.via), input.caller.via), input.caller.via);
    const row: Partial<SessionDispatch> = {
      id: input.id ?? randomUUID(),
      organizationId: input.organizationId,
      hostId: input.hostId,
      backend: input.target.backend,
      sessionKey: input.target.sessionKey,
      action: input.action,
      status: "queued",
      request: { ...request, ...(answer ? { personAnswer: true } : {}), ...(nudge ? { noteNudge: true } : {}), ...(createdAt === null ? {} : { sessionCreatedAt: createdAt }) },
      textBytes,
      leaseId: input.leaseId ?? null,
      attempts: 0,
      code: null,
      message: null,
      activity: null,
      lines: null,
      via: input.caller.via,
      requestedById: input.caller.id,
      requestedByName: input.caller.name,
      sentAt: null,
      finishedAt: null,
      // ⚠ STAMPED HERE, NOT BY THE DATABASE. Order on a session is decided by this
      // column, and SQLite's default is whole seconds: three requests in one second
      // would tie, and a row compared against its own stamp read as older than itself.
      createdAt: new Date(this.now()),
      updatedAt: new Date(this.now()),
    };
    if (along) {
      await this.repos.dispatches.manager.transaction(async (manager) => {
        await along(manager);
        await manager.getRepository(this.repos.dispatches.target).insert(row);
      });
    } else await this.repos.dispatches.insert(row);
    const saved = await this.repos.dispatches.findOneOrFail({ where: { id: row.id } });
    this.changed(input.hostId);
    this.outgoingChanged(saved);
    await this.wake(saved.id);
    return saved;
  }

  /** Throws what `submit` would refuse `input` for. Writes and sends nothing, so a tool's plan asks it too. */
  async judge(input: DispatchSubmit): Promise<{ answer: string | undefined; nudge: boolean }> {
    // What a person or an MCP caller typed is typed into the terminal as it is, so it is refused, not cleaned. A workflow step sends
    // text its definition and its inputs made, and what an issue or a webhook put in them is cleaned on the way in (`WELL_FORMED_JSON`).
    if (input.caller.via !== "flow") assertStorable({ request: input.request });
    const answer = answerAskIdOf({ action: input.action, via: input.caller.via, personAnswer: input.personAnswer, askId: input.request.askId });
    const nudge = isNoteNudge({ ...input.request, action: input.action, via: input.caller.via, noteNudge: input.noteNudge });
    // pdmux wakes a session with its own sentence or not at all.
    if (input.caller.via === "note" && !(input.action === "send" && isNoteLine(input.request.text))) throw new AppException("VALIDATION_FAILED", "Only pdmux's own sentence about notes can wake a session", 400);
    const refusal = await this.gate(input.organizationId, input.hostId, input.target, input.leaseId ?? null, { ...readsOnly(input.action), answer, nudge });
    if (refusal) throw refusal;
    await this.assertAgentFloor(input.organizationId, input.hostId, input.target, input.action, input.request);
    return { answer, nudge };
  }

  /** The row as it stands, scoped. */
  async get(organizationId: string, id: string): Promise<SessionDispatch> {
    const row = await this.repos.dispatches.findOne({ where: { id, organizationId } });
    if (!row) throw new AppException("DISPATCH_NOT_FOUND", "Dispatch not found", 404);
    return row;
  }

  /**
   * One dispatch by its id alone, whatever scope. Only for the route that then decides, through a team
   * share, whether its caller may read it in the host's scope (`automation.http.ts`); everything else reads
   * with `get`, in a scope.
   */
  async find(id: string): Promise<SessionDispatch | null> {
    return this.repos.dispatches.findOne({ where: { id } });
  }

  /**
   * The starts and prompts sent under a lease that asked the agent to note the folder, oldest
   * first, whatever became of them. A workflow's check of what its run changed names the first:
   * a retried step forgets its earlier request, and the lease does not. Read among the lease's
   * first 100 starts and prompts on the host: the run asks on its first.
   */
  async notedUnder(organizationId: string, hostId: string, leaseId: string): Promise<SessionDispatch[]> {
    const rows = await this.repos.dispatches.find({ where: { organizationId, hostId, leaseId, action: In(["start", "send"]) }, order: { createdAt: "ASC" }, take: 100 });
    return rows.filter((row) => row.request?.noteFolder === true);
  }

  /**
   * Takes back a request that was never handed to the agent: a `queued` row closes as
   * `expired` with `code`, and nothing sends it later. A row already `sent` or finished is
   * left as it is. Returns the row as it stands.
   *
   * ⚠ A QUEUED ROW WAITS BEHIND THE SESSION'S DISPATCH IN FLIGHT and runs when that one
   * ends, however late. A caller whose request means nothing after its own deadline (a
   * cancel's interrupt, which could otherwise land in a person's turn) withdraws it there.
   */
  async withdraw(organizationId: string, id: string, code: string, message: string): Promise<SessionDispatch> {
    const row = await this.get(organizationId, id);
    if (row.status === "queued") await this.close(row, "expired", code, message);
    return this.get(organizationId, id);
  }

  /** Takes a chat message back that waits. ⚠ ONE STEP: false says that this call did not, because its turn came or it ended. */
  async takeBack(row: SessionDispatch): Promise<boolean> {
    return this.close(row, "expired", TAKEN_BACK, "Its writer took this message back before it was sent");
  }

  /** Tries a chat message that waits once more: its session's activity changed. */
  async retryHeld(id: string): Promise<void> {
    await this.wake(id);
  }

  /** Ends a chat message that was not handed over yet; one that is with the agent, or has ended, is left as it is. */
  async refuseHeld(id: string, code: string, message: string): Promise<void> {
    const row = await this.find(id);
    if (row?.status === "queued") await this.close(row, "refused", code, message);
  }

  /** Waits up to `ms` for an outcome; returns the row either way. */
  async waitFor(organizationId: string, id: string, ms: number): Promise<SessionDispatch> {
    const first = await this.get(organizationId, id);
    if (isFinal(first.status) || ms <= 0) return first;
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.get(id)?.delete(done);
        if (this.waiters.get(id)?.size === 0) this.waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(done, ms);
      const set = this.waiters.get(id) ?? new Set();
      set.add(done);
      this.waiters.set(id, set);
    });
    return this.get(organizationId, id);
  }

  // ---------------------------------------------------------------- leases

  async lease(organizationId: string, hostId: string, target: DispatchTarget, caller: DispatchCaller, ttlMs = LEASE_DEFAULT_MS, runId: string | null = null, limit?: PickLimit, along: LeaseAlong = {}): Promise<LeaseView> {
    const refusal = await this.gate(organizationId, hostId, target, null, { lease: true, manage: along.manage });
    if (refusal) throw refusal;
    const leaseId = randomUUID();
    const expiresAt = new Date(this.now() + clampLease(ttlMs));
    const resource = leaseResource(hostId, target.backend, target.sessionKey);
    const sessionCreatedAt = await this.createdAtOf(organizationId, hostId, target);
    const account: SlotClaim[] = along.account ? [{ resource: along.account, organizationId, hostId, kind: "flow", holderId: leaseId, expiresAt }] : [];
    const claimed = await this.slots.claim([{ resource, organizationId, hostId, kind: "lease", holderId: leaseId, ownerId: caller.id, runId, sessionCreatedAt, expiresAt }, ...account], limit, along.ai);
    // One of the two was taken: with the session free, it was the account.
    if (!claimed && along.account && !(await this.slots.holder(resource))) throw new AppException("ACCOUNT_BUSY", "Another run drives this account", 409);
    if (!claimed) throw new AppException("SESSION_LEASED", "Another workflow or tool holds this session", 409);
    this.changed(hostId);
    return leaseView(leaseId, hostId, target, expiresAt, { intervenedAt: null, intervenedBy: null });
  }

  /**
   * Replaces the tags a run shows on the session its lease holds; an empty list clears them. Refused
   * (`false`) when no lease of this organization stands, or the lease is not this run's (`runId`: one taken
   * by code before the column existed carries none), so the tags can only be set by the run that holds.
   *
   * ⚠ THE TEXT IS FOREIGN AND NEVER LOGGED OR AUDITED. Only counts leave this method.
   */
  async setRunTags(organizationId: string, leaseId: string, runId: string, tags: readonly string[]): Promise<boolean> {
    const slot = await this.slots.byHolder(leaseId, "lease");
    if (!slot || slot.organizationId !== organizationId) return false;
    if (slot.runId !== runId || !(await this.slots.setRunTags(leaseId, runId, tags))) return false;
    this.changed(slot.hostId);
    return true;
  }

  /**
   * Where a lease stands and who took it, whatever scope, or null when it does not. Only for the routes that
   * then decide, through a team share, whether their caller may renew or release it in the host's scope.
   */
  async leaseOf(leaseId: string): Promise<{ organizationId: string; hostId: string; target: DispatchTarget; ownerId: string | null } | null> {
    const slot = await this.slots.byHolder(leaseId, "lease");
    const parsed = slot ? parseSessionResource(slot.resource, "lease") : null;
    if (!slot || !parsed) return null;
    return { organizationId: slot.organizationId, hostId: slot.hostId, target: { backend: parsed.backend, sessionKey: parsed.sessionKey }, ownerId: slot.ownerId ?? null };
  }

  async renewLease(organizationId: string, leaseId: string, ttlMs = LEASE_DEFAULT_MS): Promise<LeaseView> {
    const slot = await this.slots.byHolder(leaseId, "lease");
    if (!slot || slot.organizationId !== organizationId) throw new AppException("LEASE_NOT_FOUND", "Lease not found or expired", 404);
    const expiresAt = new Date(this.now() + clampLease(ttlMs));
    await this.slots.extend(leaseId, expiresAt);
    const parsed = parseSessionResource(slot.resource, "lease");
    if (!parsed) throw new AppException("LEASE_NOT_FOUND", "Lease not found or expired", 404);
    return leaseView(leaseId, slot.hostId, parsed, expiresAt, slot);
  }

  async releaseLease(organizationId: string, leaseId: string): Promise<{ released: boolean }> {
    const slot = await this.slots.byHolder(leaseId, "lease");
    if (!slot || slot.organizationId !== organizationId) return { released: false };
    await this.slots.release(leaseId);
    this.changed(slot.hostId);
    return { released: true };
  }

  /**
   * Refuses the end of a session that this caller may not end now; nothing is written. Everything `gate` asks of
   * input holds, and the lease is stricter: the session is free, or `leaseId` is a lease this person took by hand.
   * ⚠ A RUN'S LEASE REFUSES ALSO WITH ITS ID: the run's steps show the id, and the session is the run's work.
   */
  async assertMayEnd(organizationId: string, hostId: string, target: DispatchTarget, caller: DispatchCaller, leaseId: string | null): Promise<void> {
    const slot = leaseId ? await this.slots.byHolder(leaseId, "lease") : null;
    if (slot && (slot.runId !== null || slot.ownerId !== caller.id)) {
      throw new AppException("SESSION_LEASED", "Another workflow or tool holds this session", 409);
    }
    const refusal = await this.gate(organizationId, hostId, target, leaseId, { lease: true, manage: true });
    if (refusal) throw refusal;
  }

  /** `assertTypable` for a change that types nothing, such as another name: without the server's switch for typing. */
  async assertManageable(organizationId: string, hostId: string, target: DispatchTarget): Promise<void> {
    const refusal = await this.gate(organizationId, hostId, target, null, { lease: false, manage: true });
    if (refusal) throw refusal;
  }

  /**
   * Runs `end` while the session is held, so no run takes it between the check and the end. Without `leaseId` a
   * lease is taken for the call and released whatever `end` does. The caller's own lease is released once the
   * session has ended, and stays theirs when it did not.
   */
  async holdToEnd<T>(organizationId: string, hostId: string, target: DispatchTarget, caller: DispatchCaller, leaseId: string | null, end: () => Promise<T>): Promise<T> {
    if (leaseId) {
      await this.assertMayEnd(organizationId, hostId, target, caller, leaseId);
      const ended = await end();
      await this.releaseLease(organizationId, leaseId);
      return ended;
    }
    const held = await this.lease(organizationId, hostId, target, caller, END_HOLD_MS, null, undefined, { manage: true });
    try {
      return await end();
    } finally {
      await this.releaseLease(organizationId, held.leaseId);
    }
  }

  /**
   * A person typed into a leased session: the lease stops taking dispatches until its
   * holder lets go, or acknowledges that typing (`acknowledgeIntervention`), so a workflow
   * never types over somebody who stepped in. `intervenedAt` follows the latest typing, so
   * an acknowledgement of older typing does not clear newer.
   *
   * ⚠ THE TYPING IS BY THE HOST'S CLOCK (`clock`) AND THE LEASE'S START BY THE SERVER'S. On a host whose clock is behind, a key
   * pressed after the lease was taken would read as from before it. `intervenedAt` and `acknowledgedAt` stay the host's.
   */
  async noteHeartbeat(hostId: string, sessions: MuxSession[], clock: HostClock = viewClock({})): Promise<void> {
    await this.forgetEndedTmux(hostId, sessions);
    const leases = await this.slots.forHosts([hostId], "lease");
    for (const slot of leases) {
      const parsed = parseSessionResource(slot.resource, "lease");
      if (!parsed) continue;
      const session = sessions.find((candidate) => sessionKeyOf(candidate, parsed.backend) === parsed.sessionKey);
      const typed = session?.activity?.humanInputAt;
      // ⚠ THE AGENT REPORTS WHOLE SECONDS AND THE LEASE HAS MILLISECONDS. A key pressed
      // in the second the lease was taken reads as earlier than it, so the person gets
      // the whole second: a false intervention pauses a workflow until somebody releases
      // it, a missed one lets it type over them.
      const taken = clock.toHost(slot.createdAt.getTime());
      if (typed === undefined || (typed + 1) * 1000 <= taken) continue;
      // The typing the holder acknowledged: the heartbeats keep reporting it.
      if (slot.acknowledgedAt && typed * 1000 <= slot.acknowledgedAt.getTime()) continue;
      const at = new Date(Math.max(typed * 1000, taken));
      if (slot.intervenedAt && slot.intervenedAt.getTime() >= at.getTime()) continue;
      const by = interventionBasis(session?.activity?.humanInputBy);
      // Typed keys are always a person's, and an agent that names no source may mean keys.
      if (await this.isOwnPrompt(hostId, parsed, clock.toServer(typed * 1000) / 1000, by)) continue;
      const marked = await this.slots.markIntervened(slot.id, at, by);
      if (!marked) continue;
      this.changed(hostId);
      // Once per stop, not per heartbeat while a person keeps typing.
      if (marked === "stopped") {
        for (const listener of this.interventions) listener({ slot, target: parsed, by });
      }
    }
  }

  /** Whether what a host reports as a person's input is a prompt pdmux submitted there itself (`own-prompt.ts`). `typed`: in seconds, by the server's clock. */
  async isOwnPrompt(hostId: string, target: DispatchTarget, typed: number, by: InterventionBasis | null): Promise<boolean> {
    return by?.source === "prompt" && (await submittedByPdmux(this.repos.dispatches, hostId, target, typed));
  }

  /**
   * A tmux session the host no longer reports loses what somebody switched on for it, its lease
   * ends, and what is still queued for it is refused (`SESSION_GONE`). What somebody switched
   * off goes with it only once the reports prove that it ended (`OffLife`).
   *
   * ⚠ tmux NUMBERS SESSIONS FROM `$0` ON EVERY SERVER, so a tmux id names a session only
   * while the host keeps reporting it. Kept past that, the permission passes to whatever
   * session a later tmux server numbers the same: measured on 2026-12-14, a new server's
   * `$0` read `enabled: true` with the old `$0`'s lease on it, and a dispatch into it
   * passed this service's gate. A server replaced between two heartbeats would show no
   * gap, so the agent sends one heartbeat without the old server's sessions first (agent
   * `tmux_server.go`); this reads that beat like any other.
   *
   * Only tmux: a native session's UUID is never reused. A tmux list that failed or timed
   * out is not an empty one: the agent keeps sending the last list it read until tmux
   * answers (agent `tmux_server.go`), so a stalled host keeps its permissions. A
   * disconnect ends nothing; only a heartbeat does.
   *
   * ⚠ A NUMBER THAT IS STILL LISTED CAN BE ANOTHER SESSION'S: tmux was replaced while the agent was away, so no beat
   * was without it. Where the host says when tmux made each session, another time is the proof (`anotherSession`). A lease
   * has its session's time itself, so also when this server was restarted together with tmux and knows no report from
   * before. A native session that came back with a new shell loses its lease by it as well, and nothing else.
   *
   * ⚠ WHAT HAS ITS SESSION'S TIME GOES BY THAT AND NOT BY THE LAST LIST. A pick that this very report woke has leased the new
   * session before this looks: the last list still has the old one under its number, and would end a lease that is right.
   *
   * ⚠ THE QUEUE IS EMPTIED HERE, NOT WHEN A REQUEST RUNS. With automated input on by default
   * the next `$0` takes input as well, and a prompt written for the session that ended
   * would be typed into it.
   */
  private async forgetEndedTmux(hostId: string, sessions: MuxSession[]): Promise<void> {
    const listed = this.tmuxListed.get(hostId);
    const live = new Map<string, number | null>();
    for (const session of sessions) {
      const key = sessionKeyOf(session, "tmux");
      if (key !== null) live.set(key, creationTime(session));
    }
    const replaced = (key: string): boolean => anotherSession(listed?.get(key), live.get(key));
    const over = (key: string): boolean => !live.has(key) || replaced(key);
    /** The same of what was taken or asked for a tmux session that was made at `madeAt`; null where it does not say. */
    const endedFor = (key: string, madeAt: number | null | undefined): boolean => (typeof madeAt === "number" ? !live.has(key) || anotherSession(madeAt, live.get(key)) : over(key));
    const forgotten = await this.switchStore.forgetEndedTmux(hostId, live, this.offLife.over(hostId, sessions));
    const leases: AutomationSlot[] = [];
    for (const slot of await this.slots.forHosts([hostId], "lease")) {
      const parsed = parseSessionResource(slot.resource, "lease");
      if (!parsed) continue;
      const createdAt = reportedCreatedAt({ lastHeartbeat: { sessions } }, parsed);
      const gone = parsed.backend === "tmux" ? endedFor(parsed.sessionKey, slot.sessionCreatedAt) : anotherSession(slot.sessionCreatedAt, createdAt);
      if (gone) leases.push(slot);
      else if (slot.sessionCreatedAt === null && createdAt !== null) {
        // ⚠ BEFORE THE LEASE HAS IT: the lease goes with its session, and its run still has to know then which one that was.
        if (slot.runId !== null) await this.leaseTime?.({ leaseId: slot.holderId, runId: slot.runId, createdAt });
        await this.slots.learnSession(slot.id, createdAt);
      }
    }
    // Asked only when one ended, or may have: nothing is known of the reports before a restart.
    const ended = listed === undefined || [...listed.keys()].some(over);
    const waiting = ended ? await this.repos.dispatches.find({ where: { hostId, backend: "tmux", status: "queued" } }) : [];
    const queued = waiting.filter(({ sessionKey, request }) => endedFor(sessionKey, request?.sessionCreatedAt));
    for (const row of queued) await this.close(row, "refused", "SESSION_GONE", "The session ended before this was sent");
    for (const slot of leases) await this.slots.release(slot.holderId);
    // ⚠ LAST: a report whose work failed is not remembered, so the next one asks for what ended again.
    // A time that could not be read this once is the one read before.
    this.tmuxListed.set(hostId, new Map([...live].map(([key, createdAt]) => [key, createdAt ?? listed?.get(key) ?? null])));
    if (forgotten === 0 && leases.length === 0 && queued.length === 0) return;
    this.logger.log(`Ended tmux sessions lost their automation host=${hostId} chosen=${forgotten} leases=${leases.length} queued=${queued.length}`);
    this.changed(hostId);
  }

  /**
   * The lease's holder saw a person's typing up to `seen` (the `humanInputAt` it read) and
   * goes on: the lease takes dispatches again, and typing after `seen` stops it again.
   * Refused (`acknowledged: false`) when nothing stands, or when the lease records typing
   * later than `seen`, which its holder has not seen.
   */
  async acknowledgeIntervention(organizationId: string, leaseId: string, seen: Date): Promise<AcknowledgeAnswer> {
    const slot = await this.slots.byHolder(leaseId, "lease");
    if (!slot || slot.organizationId !== organizationId) return { acknowledged: false, reason: "gone" };
    if (!slot.intervenedAt) return { acknowledged: false, reason: "none" };
    // Whole seconds, as the agent reports them: typing in the second the lease was taken is
    // recorded at the lease's own millisecond, later in that second than `seen`.
    const before = new Date((Math.floor(seen.getTime() / 1000) + 1) * 1000);
    if (!(await this.slots.acknowledge(slot.id, before, seen))) {
      const now = await this.slots.byHolder(leaseId, "lease");
      if (!now) return { acknowledged: false, reason: "gone" };
      if (!now.intervenedAt) return { acknowledged: false, reason: "none" };
      return { acknowledged: false, reason: "later", intervenedAt: now.intervenedAt.toISOString(), intervenedBy: now.intervenedBy ?? null };
    }
    this.changed(slot.hostId);
    return { acknowledged: true };
  }

  /** The leases a workflow run holds now, with what a person typed into each (`intervenedAt`). */
  async leasesOfRun(organizationId: string, runId: string): Promise<LeaseView[]> {
    return (await this.slots.leasesOfRun(organizationId, runId)).flatMap((slot) => {
      const parsed = parseSessionResource(slot.resource, "lease");
      return parsed ? [leaseView(slot.holderId, slot.hostId, parsed, slot.expiresAt, slot)] : [];
    });
  }

  // ---------------------------------------------------------------- the queue

  /** The job handler. Idempotent: a duplicate or late job finds nothing to do. */
  async run(payload: unknown): Promise<void> {
    const id = typeof payload === "object" && payload !== null && "id" in payload && typeof payload.id === "string" ? payload.id : null;
    if (!id) return;
    const row = await this.repos.dispatches.findOne({ where: { id } });
    if (!row || row.status !== "queued") return;
    // ⚠ BEFORE ITS AGE AND THE GATE: a pause is neither "too late" nor a refusal, and its step sends it anew. A pause
    // that begins after this look takes the row back itself (`withdraw`), or finds it sent.
    const paused = row.via === "flow" && this.runLook ? await this.runLook(row) : null;
    if (paused) {
      await this.close(row, "expired", paused.code, paused.message);
      // It held no slot, so nothing above woke what waited behind it.
      await this.wakeWaitersOf(resourcesOf(row));
      return;
    }
    const inlet = isInlet(row);
    if (this.now() - row.createdAt.getTime() > ttlOf(row)) {
      await this.close(row, "expired", "QUEUE_EXPIRED", "Nothing could run it before it expired");
      return;
    }
    // First come, first served on one session: the oldest waiter goes, not this one.
    // Found by ordering rather than by comparing stamps, which a database may store
    // at another precision than the parameter it is compared with.
    // ⚠ A CHAT MESSAGE CAN WAIT AN HOUR, so only a later one of its kind stands behind it: an answer to the question that
    // keeps it waiting must go in before it.
    const oldest = (await this.waitingIn(row)).find((each) => inlet || !isInlet(each));
    if (oldest && oldest.id !== row.id) {
      // An older message has its own next try; waking it from every one behind it would try it once for each.
      if (!isInlet(oldest)) await this.wake(oldest.id);
      return;
    }
    // A queued chat action cannot follow an agent reconnect or a disconnected conversation.
    const guard = row.request?.conversationGuard;
    if (guard && !inlet && (this.transport.connectedSince?.(row.hostId) !== guard.since || (guard.id && !await this.chatActive?.(guard.id)))) {
      await this.close(row, "refused", "CONVERSATION_INACTIVE", "The conversation or its agent connection changed");
      return;
    }
    let go: OutgoingGo | null = null;
    if (inlet) {
      const look = await this.lookAt(row);
      if ("later" in look) {
        await this.hold(row, look.later);
        return;
      }
      if ("refuse" in look) {
        await this.close(row, "refused", look.refuse, look.message);
        return;
      }
      go = look.go;
    }
    const nudge = isNoteNudge({ ...row.request, action: row.action, via: row.via });
    const refusal = await this.gate(row.organizationId, row.hostId, { backend: row.backend, sessionKey: row.sessionKey }, row.leaseId, {
      ...readsOnly(row.action),
      nudge,
      answer: row.request?.personAnswer === true ? answerAskIdOf({ action: row.action, via: row.via, personAnswer: true, askId: row.request.askId }) : undefined,
    });
    if (refusal) {
      // Offline at request time is refused; gone since then is waited out until the row expires.
      if (refusal.code === "HOST_OFFLINE") {
        if (inlet) await this.hold(row, refusal.code);
        else await this.wake(row.id, this.retryDelay(row));
        return;
      }
      await this.close(row, "refused", refusal.code, refusal.message);
      return;
    }
    // ⚠ JUDGED HERE, WHERE ONE SESSION'S ROWS ARE TAKEN ONE AFTER ANOTHER: of two processes that each recorded a
    // wake, the second one's reads that the first went out.
    if (nudge || row.via === "note") {
      const held = this.noteLook ? await this.noteLook(row) : { code: "NOTES_UNCHECKED", message: "Nothing could tell whether notes still wait, so nothing was sent" };
      if (held) {
        await this.close(row, "expired", held.code, held.message);
        return;
      }
    }
    const timeoutMs = row.request?.timeoutMs ?? DISPATCH_TIMEOUT_MS;
    const expiresAt = new Date(this.now() + timeoutMs + SERVER_GRACE_MS + SLOT_GRACE_MS);
    const claimed = await this.slots.claim(resourcesOf(row).map((resource) => ({
      resource,
      organizationId: row.organizationId,
      hostId: row.hostId,
      kind: "dispatch" as const,
      holderId: row.id,
      expiresAt,
    })));
    // Held by another dispatch: its release wakes this row.
    if (!claimed) return;
    // ⚠ ASKED AGAIN NOW THAT NOTHING ELSE CAN BE WITH THE AGENT: an older message that was, when this one was found to be the
    // first, may have come back unsent since. It is queued before it lets go of the session, so it is seen here.
    if (inlet && (await this.waitingIn(row)).find((each) => isInlet(each))?.id !== row.id) {
      await this.releaseAndWake(row.id);
      return;
    }
    // ⚠ CONSENTS GO ONLY TO AN AGENT THAT LOOKS AT THE FOLDER FIRST, judged by the version
    // the host reports when the start is sent, not when it was asked for.
    // ⚠ READ BEFORE THE ROW IS `sent`. A read that fails after it would leave a row holding the
    // slots with no frame sent and no timer to settle it; here nothing has gone, so it ends
    // `refused` with no `sentAt`: a row that certainly typed nothing, which the engine neither
    // counts as maybe typed nor takes as the run's folder note when the step is retried.
    let withheld: boolean;
    let agentVersion: string | null;
    try {
      withheld = await this.consentWithheld(row);
      agentVersion = await this.cliAgentVersion(row);
    } catch (error: unknown) {
      this.logger.warn(`Read host before dispatch failed id=${row.id}: ${String(error)}`);
      const known = error instanceof AppException ? error : null;
      await this.close(row, "refused", known?.code ?? HOST_READ_FAILED, known?.message ?? "The host could not be read before sending, so nothing was sent");
      // `close` frees them when it moved the row; a row moved meanwhile by another holds none either.
      await this.releaseAndWake(row.id);
      return;
    }
    // The row says how it went, for who asks later whether its prompt was pdmux's own (`own-prompt.ts`).
    const otherWay = go !== null && go.typed !== isTyped(row);
    if (otherWay) row.request = { ...row.request, typed: go?.typed === true };
    const moved = await this.repos.dispatches.update(
      { id: row.id, status: "queued" },
      {
        status: "sent",
        sentAt: new Date(this.now()),
        attempts: row.attempts + 1,
        // Set or cleared on every send: a start sent again after a retry is judged again.
        ...(withheld !== (row.request?.startConsentWithheld === true) ? { request: noted(row.request, withheld) } : otherWay ? { request: row.request } : {}),
      },
    );
    if (!moved.affected) {
      await this.releaseAndWake(row.id);
      return;
    }
    this.changed(row.hostId);
    // ⚠ THE CLI'S CONVERSATION AS THE CHAT HAS IT NOW: when the message was written the chat may not have known it yet, and
    // without it the agent gives the message to whatever conversation is open.
    const frame = dispatchFrame(go?.cliId ? { ...row, request: { ...row.request, expectedCliId: go.cliId } } : row, timeoutMs, withheld, agentVersion);
    if ((guard && !inlet && this.transport.connectedSince?.(row.hostId) !== guard.since) || !this.transport.sendToHost(row.hostId, frame)) {
      // Never left this process, so sending it later cannot type it twice.
      await this.settle(row.hostId, { commandId: row.id, code: "HOST_OFFLINE", message: "The host's agent is not connected", lines: [] });
      return;
    }
    const timer = setTimeout(() => {
      void this.settle(row.hostId, { commandId: row.id, code: "AGENT_SILENT", message: "The agent did not answer before the deadline", lines: [] })
        .catch((error: unknown) => this.logger.warn(`Settle silent dispatch failed id=${row.id}: ${String(error)}`));
    }, timeoutMs + SERVER_GRACE_MS);
    // Never what keeps the process alive: after a restart the sweeper decides instead.
    timer.unref?.();
    this.timers.set(row.id, { hostId: row.hostId, timer });
  }

  /**
   * An agent's answer, or this process's own verdict on a missing one. The row is moved
   * only from `sent`, so a late answer after the sweeper already decided changes nothing.
   */
  async settle(hostId: string, result: SettledResult): Promise<void> {
    const pending = this.timers.get(result.commandId);
    if (pending) {
      clearTimeout(pending.timer);
      this.timers.delete(result.commandId);
    }
    // The chat's record can mark a message between the read and the write (`request.cleared`), once at most.
    for (let tries = 0; tries < 3; tries += 1) if (await this.settleOnce(hostId, result)) return;
  }

  /** False where the row changed since it was read, so that what was decided does not hold. */
  private async settleOnce(hostId: string, result: SettledResult): Promise<boolean> {
    const row = await this.repos.dispatches.findOne({ where: { id: result.commandId, hostId } });
    if (!row || row.status !== "sent") return true;
    const inlet = isInlet(row);
    const typed = inlet && isTyped(row);
    const end = typed ? typedEnd(result.code, result.activity) : null;
    // Nothing was typed, and it can be tried again: a message waits for that.
    const code = end === "waits" || (inlet && result.code === "NOT_READY") ? "INLET_LATER" : result.code;
    const outcome = end === "unknown" ? "needs-attention" : outcomeOf(row.action, code);
    // ⚠ THE RECORD KNOWS BETTER THAN A LOST ANSWER, AND NOT BETTER THAN "NOTHING WAS HANDED OVER": then the same words were
    // somebody's at the terminal, and the message has not been said.
    if (row.request?.cleared === true && (outcome === "needs-attention" || outcome === "failed")) {
      return this.close(row, "done", "ok", null, result.activity ?? null, null, "sent");
    }
    if (outcome === "retry" && this.now() - row.createdAt.getTime() < ttlOf(row)) {
      // Nothing of a message was handed over, so it was never sent: `sentAt` must not read as input into the session.
      const back = await this.repos.dispatches.update(asRead(row, "sent"), { status: "queued", code, ...(inlet ? { sentAt: null, updatedAt: new Date(this.now()), request: unclearedRequest(row.request) } : {}) });
      if (back.affected && inlet) {
        // What waits behind it does not defer to it, but for the messages.
        await this.wakeWaitersOf(await this.slots.release(row.id), false);
        // ⚠ NOT LONGER THE LONGER IT WAITED (`retryDelay`): the agent takes a few sessions at a time and has a place again in
        // a second or two, while a message that stood in line behind others is old before its first try.
        if (!HELD_CODES.has(code)) await this.wake(row.id, BUSY_RETRY_MS);
        this.changed(row.hostId);
        this.outgoingChanged(row);
      } else if (back.affected) {
        // ⚠ RELEASED WITHOUT WAKING. This row is now the session's oldest waiter, so the
        // usual wakeup would run it again at once instead of after the back-off; the
        // newer rows behind it defer to it anyway.
        await this.slots.release(row.id);
        await this.wake(row.id, this.retryDelay(row));
        this.changed(row.hostId);
      }
      return Boolean(back.affected);
    }
    const status: DispatchStatus = outcome === "retry" ? "expired" : outcome;
    // An agent older than the fields never sends them: false, as before.
    const accepted: StartAccepted = {
      bypassWarningAccepted: row.action === "start" && result.bypassWarningAccepted === true,
      folderTrustAccepted: row.action === "start" && result.folderTrustAccepted === true,
      folderTrustDeclares: row.action === "start" ? knownDeclares(result.folderTrustDeclares) : null,
      folderTrustFolder: row.action === "start" ? result.folderTrustFolder ?? null : null,
      folderTrustWhy: row.action === "start" ? knownWhy(result.folderTrustWhy) : null,
      bypassWarningWouldAccept: row.action === "start" && result.bypassWarningWouldAccept === true,
    };
    return this.close(row, status, inlet && outcome === "retry" ? "QUEUE_EXPIRED" : typed ? typedCode(code) : code, result.message || null, result.activity ?? null, row.action === "screen" ? result.lines : null, "sent", accepted);
  }

  /** Drops the in-process deadlines; the slots' expiry covers what they would have decided. */
  stop(): void {
    for (const pending of this.timers.values()) clearTimeout(pending.timer);
    this.timers.clear();
  }

  /** The minute schedule. */
  async sweep(): Promise<void> {
    const now = this.now();
    for (const slot of await this.slots.expire()) {
      if (slot.kind === "lease") {
        this.changed(slot.hostId);
        continue;
      }
      // A workflow step's slot, or its job's: the workflow sweeper wakes its waiters.
      if (slot.kind === "flow" || slot.kind === "job") continue;
      const row = await this.repos.dispatches.findOne({ where: { id: slot.holderId } });
      if (row?.status === "sent") {
        await this.settle(row.hostId, { commandId: row.id, code: "AGENT_SILENT", message: "No answer arrived before the slot expired", lines: [] });
      }
      await this.wakeWaitersOf([slot.resource]);
    }
    // ⚠ A `sent` ROW WHOSE SLOT IS GONE IS SETTLED HERE. The next claim on the session clears a lapsed slot away without looking
    // whose it was, and the deadline was in the process that ended: nothing else would ever settle it.
    const late = now - SERVER_GRACE_MS - SLOT_GRACE_MS;
    for (const row of await this.repos.dispatches.find({ where: { status: "sent", sentAt: LessThan(new Date(late)) }, order: { sentAt: "ASC" }, take: 500 })) {
      if ((row.sentAt?.getTime() ?? 0) + (row.request?.timeoutMs ?? DISPATCH_TIMEOUT_MS) >= late) continue;
      await this.settle(row.hostId, { commandId: row.id, code: "AGENT_SILENT", message: "No answer arrived in the time it had", lines: [] });
    }
    // Read apart: messages that wait an hour must not fill the page and keep a lost wakeup from being seen.
    const oldest = (request: typeof INLET_ROW): Promise<SessionDispatch[]> => this.repos.dispatches.find({ where: { status: "queued", request }, order: { createdAt: "ASC" }, take: 500 });
    for (const row of [...await oldest(NOT_INLET_ROW), ...await oldest(INLET_ROW)]) {
      if (now - row.createdAt.getTime() > ttlOf(row)) {
        await this.close(row, "expired", "QUEUE_EXPIRED", "Nothing could run it before it expired");
      } else if (now - row.updatedAt.getTime() > MISSED_WAKEUP_MS) {
        await this.wake(row.id);
      }
    }
    const cutoff = new Date(now - RETENTION_MS);
    await this.repos.dispatches.delete({ status: In(FINAL as DispatchStatus[]), createdAt: LessThan(cutoff) });
  }

  // ---------------------------------------------------------------- internals

  /** What becomes of a chat message whose turn came. */
  private async lookAt(row: SessionDispatch): Promise<OutgoingLook> {
    // Without its words it would go in as an empty prompt.
    if (!row.request?.text) return { refuse: "SEND_EMPTY", message: "The text of this message is gone" };
    return this.outgoing ? this.outgoing.look(row) : { refuse: "CONVERSATION_INACTIVE", message: "Nothing could tell whether the conversation still stands" };
  }

  /** What waits for one session, first come first. */
  private async waitingIn({ hostId, backend, sessionKey }: DispatchTarget & { hostId: string }): Promise<SessionDispatch[]> {
    return this.repos.dispatches.find({ where: { hostId, backend, sessionKey, status: "queued" }, order: { createdAt: "ASC", id: "ASC" } });
  }

  /**
   * Leaves a chat message waiting. ⚠ NO TIMER OF ITS OWN: the session's next change tries it again (`retryHeld`), and the
   * sweeper once a minute, which also reaches it after a restart.
   */
  private async hold(row: SessionDispatch, code: string): Promise<void> {
    await this.repos.dispatches.update({ id: row.id, status: "queued" }, { code, updatedAt: new Date(this.now()) });
    if (row.code !== code) this.outgoingChanged(row);
  }

  private outgoingChanged(row: SessionDispatch): void {
    if (isInlet(row)) this.outgoing?.changed(row);
  }

  /** Longer the longer it has waited, so a host that stays away costs a handful of jobs. */
  private retryDelay(row: SessionDispatch): number {
    const age = this.now() - row.createdAt.getTime();
    return Math.min(30_000, Math.max(2_000, Math.round(age / 4)));
  }

  /**
   * The gate a dispatch passes, without the lease: for keys typed through a terminal as a
   * person's would be (`session_send_keys`). Throws its refusal.
   *
   * ⚠ THE LEASE IS LEFT OUT ON PURPOSE, not forgotten. Those keys are a viewer's input, so a
   * lease on the session sees a person step in — the same as somebody pressing a key in the
   * pane. Refusing them for a lease would make them something other than a person's typing;
   * letting them through unseen would make them a way around one.
   */
  async assertTypable(organizationId: string, hostId: string, target: DispatchTarget): Promise<void> {
    const refusal = await this.gate(organizationId, hostId, target, null, { lease: false });
    if (refusal) throw refusal;
  }

  /**
   * ⚠ AN OLDER AGENT DROPS A FRAME IT CANNOT PARSE, it does not refuse it: the row would
   * wait out its deadline and then ask a person whether the text went in. Refused here
   * instead, before anything is recorded, naming the version it needs.
   */
  private async assertAgentFloor(organizationId: string, hostId: string, target: DispatchTarget, action: DispatchAction, request: DispatchRequest): Promise<void> {
    const floor = dispatchFloor(action, request);
    if (!floor) return;
    const host = await this.hosts.get(organizationId, hostId, target.backend === "native");
    if (!agentAtLeast(host.agentVersion, floor)) throw new AppException(AGENT_TOO_OLD, agentTooOldMessage(floor), 409);
  }

  /**
   * Whether a start's consents and its judge-only field are kept from this host's agent: it
   * reports a version older than `AGENT_FLOOR.folderLookBelow`, or none that reads as one. Such
   * an agent trusts any folder it is told to, a parent of every work folder or the home folder
   * included, and ignores the judge-only field and presses; sent none of them, its start waits
   * at the CLI's first question for a person.
   */
  private async consentWithheld(row: SessionDispatch): Promise<boolean> {
    const request = row.request ?? {};
    if (row.action !== "start" || !(request.acceptFolderTrust === true || request.acceptBypassWarning === true || request.judgeStartQuestions === true)) return false;
    const host = await this.hosts.get(row.organizationId, row.hostId, row.backend === "native");
    return !agentAtLeast(host.agentVersion, "folderLookBelow");
  }

  /**
   * The version of the host's agent when the row is a start in `cli`, judged when it is sent as the
   * consents are; null for anything else, which the frame does not read it for (`sentPermissionMode`).
   */
  private async cliAgentVersion(row: SessionDispatch): Promise<string | null> {
    if (row.action !== "start" || row.request?.permissionMode !== "cli") return null;
    return (await this.hosts.get(row.organizationId, row.hostId, row.backend === "native")).agentVersion;
  }

  /** Whether `digest` names the question the session's CLI asks in the server's latest view of it. */
  private async answersAskNow(organizationId: string, hostId: string, target: DispatchTarget, digest: string | undefined): Promise<boolean> {
    const getView = this.hosts.getView?.bind(this.hosts);
    if (digest === undefined || !getView) return false;
    const view = await getView(organizationId, hostId);
    const found = view.sessions.find((candidate) => sessionKeyOf(candidate, target.backend) === target.sessionKey);
    return answersAsk(digest, found?.activity?.ask);
  }

  /**
   * When a person last answered the CLI's question in this session through pdmux's own request
   * (`personAnswer`) since `sinceMs`, in ms, or null. The step of the run holding the lease keeps
   * it as it keeps an answer typed in a terminal (`personAnswerOutput`).
   */
  async personAnsweredSince(organizationId: string, hostId: string, target: DispatchTarget, sinceMs: number): Promise<number | null> {
    const rows = await this.repos.dispatches.find({
      where: { organizationId, hostId, backend: target.backend, sessionKey: target.sessionKey, action: "keys", via: "web", status: "done", createdAt: MoreThanOrEqual(new Date(sinceMs)) },
      order: { createdAt: "DESC" },
      take: 20,
    });
    const answered = rows.find((row) => row.request?.personAnswer === true);
    return answered ? (answered.finishedAt ?? answered.updatedAt).getTime() : null;
  }

  /**
   * What pdmux was asked to type or press in this session since `sinceMs`, the latest first, whoever asked. ⚠ THE HOST CALLS NONE OF IT
   * TYPING (`humanInputAt`): a prompt a person sent from a page or through MCP is known here alone. Left out is what never went out.
   * `via`: only what came by one of these ways.
   */
  async inputSince(organizationId: string, hostId: string, target: DispatchTarget, sinceMs: number, via?: readonly DispatchVia[]): Promise<Array<Pick<SessionDispatch, "id" | "via">>> {
    const rows = await this.repos.dispatches.find({
      where: { organizationId, hostId, backend: target.backend, sessionKey: target.sessionKey, action: In(["send", "start", "keys", "interrupt"]), ...(via ? { via: In([...via]) } : {}), createdAt: MoreThanOrEqual(new Date(sinceMs)) },
      select: { id: true, via: true, status: true, sentAt: true },
      order: { createdAt: "DESC" },
      take: 100,
    });
    return rows.filter(({ status, sentAt }) => sentAt !== null || (status !== "refused" && status !== "expired"));
  }

  /** The lease that stands on the session the host reports under this key. */
  private async leaseOn(host: Host, target: DispatchTarget, leaseId: string | null): Promise<AutomationSlot | null> {
    const found = await this.slots.holder(leaseResource(host.id, target.backend, target.sessionKey));
    // One of the session that had this key before keeps nobody out of this one; the report that shows it ends it. What its own
    // holder sends goes out with the time of the session it holds, so the agent refuses it and says why.
    return found && found.holderId !== leaseId && anotherSession(found.sessionCreatedAt, reportedCreatedAt(host, target)) ? null : found;
  }

  /** Whether a run or a tool holds the session, so that nobody else types there now. */
  async isHeld(organizationId: string, hostId: string, target: DispatchTarget): Promise<boolean> {
    return (await this.leaseOn(await this.hosts.get(organizationId, hostId, target.backend === "native"), target, null)) !== null;
  }

  private async gate(
    organizationId: string,
    hostId: string,
    target: DispatchTarget,
    leaseId: string | null,
    options: { lease: boolean; answer?: string | undefined; nudge?: boolean; manage?: boolean | undefined } = { lease: true },
  ): Promise<AppException | null> {
    // `manage`: the session is ended or renamed. Nothing is typed, so the server's switch for typing does not apply.
    if (options.manage !== true && !(await this.enabled())) {
      return new AppException("AUTOMATION_DISABLED", "Automated input is turned off on this server", 403);
    }
    const settings = await this.settings.resolve(organizationId);
    if (settings.automationPaused) {
      return new AppException("AUTOMATION_PAUSED", "Automated input is paused for this fleet", 409);
    }
    let host: Host;
    try {
      host = await this.hosts.get(organizationId, hostId, target.backend === "native");
    } catch (error: unknown) {
      if (error instanceof AppException) return error;
      throw error;
    }
    if (!host.enabled) return new AppException("HOST_DISABLED", "This host is disabled", 409);
    // ⚠ THE ONE GATE A PERSON'S REQUEST TO READ THE NOTES PASSES (`isNoteNudge`); every other line here holds for it.
    if (options.nudge !== true && !(await this.switchStore.of(organizationId, { ...target, hostId }, settings)).enabled) {
      return new AppException("SESSION_AUTOMATION_OFF", "Automated input is off for this session. Turn it on in the pane menu, or for every session in the fleet settings.", 409);
    }
    const lease = options.lease ? await this.leaseOn(host, target, leaseId) : null;
    // ⚠ A PERSON'S ANSWER TO THE QUESTION THE CLI ASKS NOW passes a lease somebody else holds, and is no
    // intervention: the run goes on (`answerAskIdOf`). Checked again when the row goes out.
    const answers = lease ? lease.holderId !== leaseId && (await this.answersAskNow(organizationId, hostId, target, options.answer)) : false;
    if (options.lease && !answers) {
      if (lease && lease.holderId !== leaseId) {
        return new AppException("SESSION_LEASED", "Another workflow or tool holds this session", 409);
      }
      if (leaseId && !lease) return new AppException("LEASE_NOT_FOUND", "Lease not found or expired", 409);
      if (lease?.intervenedAt) {
        const by = lease.intervenedBy ?? null;
        return new AppException("LEASE_INTERVENED", interventionMessage(by, lease.runId !== null), 409, { intervenedBy: by });
      }
    }
    if (!this.transport.isConnected(hostId)) {
      return new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
    }
    // ⚠ BEFORE WHAT IT CAN DO IS READ: until its hello is handled an agent that can looks like one that is too old.
    if (!this.transport.isReady(hostId)) {
      return new AppException("HOST_OFFLINE", "This host's agent has just connected and has not said yet what it can do", 409, { connecting: true });
    }
    const ability = this.transport.terminalAbility(hostId);
    if (ability.dispatch === undefined) {
      return new AppException("HOST_DISPATCH_UNSUPPORTED", "This host's agent is too old to take automated input. Update it from the dashboard.", 409);
    }
    if (!ability.dispatch) {
      return new AppException("DISPATCH_DISABLED", "Automated input is turned off on this host", 409);
    }
    return null;
  }

  private async wake(id: string, delayMs = 0): Promise<void> {
    try {
      await this.queue.enqueue(DISPATCH_JOB, { id }, delayMs > 0 ? { delayMs } : undefined);
      await this.repos.dispatches.update({ id, status: "queued" }, { updatedAt: new Date(this.now()) });
    } catch (error: unknown) {
      // The sweeper wakes it within a minute.
      this.logger.warn(`Enqueue dispatch failed id=${id}: ${String(error)}`);
    }
  }

  private async releaseAndWake(holderId: string): Promise<void> {
    await this.wakeWaitersOf(await this.slots.release(holderId));
  }

  /** The oldest waiter of each freed resource goes next, and with `messages` the oldest chat message beside it: it may have to wait on. */
  private async wakeWaitersOf(resources: string[], messages = true): Promise<void> {
    for (const resource of resources) {
      const session = parseSessionResource(resource, "session");
      if (session) {
        const waiting = await this.waitingIn(session);
        const next = waiting.find((each) => !isInlet(each));
        if (next) await this.wake(next.id);
        const message = messages ? waiting.find((each) => isInlet(each)) : undefined;
        if (message) await this.wake(message.id);
        continue;
      }
      const start = /^host:([0-9a-f-]{36}):ai-start$/.exec(resource);
      if (start?.[1]) {
        const next = await this.repos.dispatches.findOne({ where: { hostId: start[1], action: "start", status: "queued" }, order: { createdAt: "ASC" } });
        if (next) await this.wake(next.id);
      }
    }
  }

  private async close(
    row: SessionDispatch,
    status: DispatchStatus,
    code: string,
    message: string | null,
    activity: MuxActivity | null = null,
    lines: string[] | null = null,
    from: DispatchStatus = "queued",
    accepted: StartAccepted = NOTHING_ACCEPTED,
  ): Promise<boolean> {
    const moved = await this.repos.dispatches.update(
      asRead(row, from),
      {
        status,
        // The agent's words, cut by code point and made well-formed (PostgreSQL refuses a NUL in a text column).
        code: wellFormed(code),
        message: message ? cutText(wellFormed(message), 512).text : null,
        activity,
        lines,
        bypassWarningAccepted: accepted.bypassWarningAccepted,
        folderTrustAccepted: accepted.folderTrustAccepted,
        folderTrustDeclares: accepted.folderTrustDeclares,
        folderTrustFolder: accepted.folderTrustFolder,
        folderTrustWhy: accepted.folderTrustWhy,
        bypassWarningWouldAccept: accepted.bypassWarningWouldAccept,
        finishedAt: new Date(this.now()),
        // ⚠ THE TEXT GOES THE MOMENT IT IS NO LONGER NEEDED. A chat still shows a message's (`conversations/outgoing.ts`).
        request: isInlet(row) ? endedMessage(row, status, code) : withoutText(row.request),
      },
    );
    if (!moved.affected) return false;
    await this.releaseAndWake(row.id);
    // It held no slot, so nothing above woke the message behind it.
    if (from === "queued" && isInlet(row)) await this.wakeWaitersOf(resourcesOf(row));
    const closed = await this.repos.dispatches.findOne({ where: { id: row.id } });
    if (closed) {
      for (const resolve of this.waiters.get(row.id) ?? []) resolve(closed);
      for (const listener of this.outcomes) listener(closed);
    }
    this.changed(row.hostId);
    this.outgoingChanged(row);
    return true;
  }
}

/** The row as it was read: in this state, and a chat message with or without the mark that its chat's record has it. */
function asRead(row: SessionDispatch, status: DispatchStatus): FindOptionsWhere<SessionDispatch> {
  return { id: row.id, status, ...(isInlet(row) ? { request: row.request?.cleared === true ? CLEARED_ROW : UNCLEARED_ROW } : {}) };
}

/** What is kept of a chat message that ended: nothing to show once it was taken back or its record has it, else its text. */
function endedMessage(row: SessionDispatch, status: DispatchStatus, code: string): DispatchRequest {
  return code === TAKEN_BACK || (status === "done" && row.request?.cleared === true) ? clearedRequest(row.request) : unclearedRequest(row.request);
}

/** How long a request may wait for its turn. */
function ttlOf(row: Pick<SessionDispatch, "request">): number {
  return isInlet(row) ? INLET_TTL_MS : QUEUE_TTL_MS;
}

/** What a request holds while it is under way: its session, and for a start the host's one place for starting an AI CLI. */
function resourcesOf(row: SessionDispatch): string[] {
  const session = sessionResource(row.hostId, row.backend, row.sessionKey);
  return row.action === "start" ? [session, aiStartResource(row.hostId)] : [session];
}

export function automationKey(hostId: string, backend: string, sessionKey: string): string {
  return `${hostId}/${backend}/${sessionKey}`;
}

export function sessionKeyOf(session: MuxSession, backend: DispatchBackend): string | null {
  if ((session.backend ?? "tmux") !== backend) return null;
  return backend === "native" ? session.sessionId ?? null : session.tmuxId ?? null;
}

/** When the session `target` names was created, as the host's last report says (`creationTime`). */
function reportedCreatedAt(host: { lastHeartbeat?: { sessions?: readonly MuxSession[] } | null }, target: DispatchTarget): number | null {
  const session = (host.lastHeartbeat?.sessions ?? []).find((candidate) => sessionKeyOf(candidate, target.backend) === target.sessionKey);
  return session ? creationTime(session) : null;
}

/** The session a switch is chosen for: what is chosen for a native one stays when it comes back with a new shell. */
function chosenFor(host: Pick<Host, "lastHeartbeat">, target: DispatchTarget): number | null {
  return target.backend === "native" ? null : reportedCreatedAt(host, target);
}

export function toView(row: SessionDispatch): DispatchView {
  return {
    id: row.id,
    hostId: row.hostId,
    backend: row.backend,
    sessionKey: row.sessionKey,
    action: row.action,
    status: row.status,
    code: row.code,
    message: row.message,
    textBytes: row.textBytes,
    attempts: row.attempts,
    activity: row.activity,
    lines: row.lines ?? [],
    via: row.via,
    requestedByName: row.requestedByName,
    createdAt: row.createdAt.toISOString(),
    sentAt: row.sentAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/**
 * The frame for a row. `agentVersion` is read only for a start in `cli`: an agent older than the
 * mode is sent `default` (`sentPermissionMode`).
 */
export function dispatchFrame(row: SessionDispatch, timeoutMs: number, withheld: boolean, agentVersion: string | null): AgentDownstream {
  const request = row.request ?? {};
  const consents = !withheld && request.judgeStartQuestions !== true;
  return {
    type: "dispatch",
    dispatch: {
      commandId: row.id,
      backend: row.backend,
      ...(row.backend === "native" ? { sessionId: row.sessionKey } : { tmuxId: row.sessionKey }),
      // An agent that predates the field ignores it and types into whichever session has the number.
      ...(request.sessionCreatedAt === undefined ? {} : { sessionCreatedAt: request.sessionCreatedAt }),
      ...(request.expectedProfile ? { expectedProfile: request.expectedProfile } : {}),
      ...(request.expectedCliId ? { expectedCliId: request.expectedCliId } : {}),
      action: row.action,
      text: request.text ?? "",
      submit: request.submit ?? true,
      ...(request.program ? { program: request.program } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      permissionMode: sentPermissionMode(request.permissionMode, agentVersion),
      keys: request.keys ?? [],
      ...(request.askId ? { askId: request.askId } : {}),
      ...(request.askId && request.answer ? { answer: request.answer } : {}),
      ...(request.cwd ? { cwd: request.cwd } : {}),
      timeoutMs,
      // ⚠ A START THAT JUDGES ACCEPTS NOTHING, whatever else the row holds; an agent too old to
      // look at the folder is sent none of the three (`consentWithheld`).
      acceptBypassWarning: consents && request.acceptBypassWarning === true,
      acceptFolderTrust: consents && request.acceptFolderTrust === true,
      judgeStartQuestions: !withheld && request.judgeStartQuestions === true,
      // An agent that predates the field ignores it and notes nothing.
      noteFolder: request.noteFolder === true,
      // An agent that predates the field ignores it and presses the key on a question too.
      busyOnly: request.busyOnly === true,
      ...(request.inlet === true && request.typed !== true ? { inlet: true } : {}),
    },
  };
}

/**
 * The request as recorded: the consents to accept a CLI's bypass warning and its question
 * about trusting the start's folder stay only on a workflow's start in a mode that asks
 * before nothing. The workflow engine sets them only under the owner's `allowBypass`; a
 * person's start, a REST call or an MCP tool never carries them, whatever they send.
 */
export function consentKept(action: DispatchAction, request: DispatchRequest, via: DispatchVia): DispatchRequest {
  // `startConsentWithheld` is the service's note, set when the start is sent: never a caller's.
  const { acceptBypassWarning, acceptFolderTrust, judgeStartQuestions, folderTrustHeld, startConsentWithheld: _withheld, ...rest } = request;
  if (acceptBypassWarning === undefined && acceptFolderTrust === undefined && judgeStartQuestions === undefined && folderTrustHeld === undefined) return rest;
  if (action !== "start" || via !== "flow" || !asksBeforeNothing(request.permissionMode)) return rest;
  return {
    ...rest,
    ...(acceptBypassWarning === true ? { acceptBypassWarning } : {}),
    ...(acceptFolderTrust === true ? { acceptFolderTrust } : {}),
    ...(judgeStartQuestions === true ? { judgeStartQuestions } : {}),
    ...(folderTrustHeld === true ? { folderTrustHeld } : {}),
  };
}

/**
 * The request as recorded: the ask to note the folder stays only on a workflow's start or
 * prompt. A person, a REST call or an MCP tool never has the agent note a folder.
 */
export function noteKept(action: DispatchAction, request: DispatchRequest, via: DispatchVia): DispatchRequest {
  if (request.noteFolder === undefined) return request;
  const { noteFolder, ...rest } = request;
  if (noteFolder !== true || via !== "flow" || (action !== "start" && action !== "send")) return rest;
  return { ...rest, noteFolder };
}

/** The request with the service's note that its consents were withheld, set or cleared. */
function noted(request: DispatchRequest | null, withheld: boolean): DispatchRequest {
  const { startConsentWithheld: _withheld, ...rest } = request ?? {};
  return withheld ? { ...rest, startConsentWithheld: true } : rest;
}

export function withoutText(request: DispatchRequest | null): DispatchRequest | null {
  if (!request) return null;
  const { text: _text, ...rest } = request;
  return rest;
}

function clampLease(ttlMs: number): number {
  return Math.min(LEASE_MAX_MS, Math.max(60_000, Math.trunc(ttlMs)));
}

function leaseView(leaseId: string, hostId: string, target: DispatchTarget, expiresAt: Date, slot: Pick<AutomationSlot, "intervenedAt" | "intervenedBy">, run?: RunHoldView): LeaseView {
  return {
    ...(run ? { run } : {}),
    leaseId,
    hostId,
    backend: target.backend,
    sessionKey: target.sessionKey,
    expiresAt: expiresAt.toISOString(),
    intervenedAt: slot.intervenedAt?.toISOString() ?? null,
    intervenedBy: slot.intervenedAt ? (slot.intervenedBy ?? null) : null,
  };
}

function parseSessionResource(resource: string, prefix: "session" | "lease"): (DispatchTarget & { hostId: string }) | null {
  const match = new RegExp(`^${prefix}:([0-9a-f-]{36})/(native|tmux)/(.+)$`).exec(resource);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return { hostId: match[1], backend: match[2] as DispatchBackend, sessionKey: match[3] };
}
