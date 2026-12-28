/**
 * What the tools are allowed to reach, and nothing more.
 *
 * ⚠ WHY THIS IS AN INTERFACE RATHER THAN AN HTTP CLIENT ONTO OUR OWN REST API.
 * The obvious shape — the tools call `/hosts/:id` over loopback, so permissions
 * live in exactly one place — needs those routes to accept this credential. They
 * do not: every fleet route takes a browser session. Teaching them to accept an
 * MCP key as well would open the WHOLE fleet surface to it, including routes that
 * have no business being reachable by a coding CLI, and the blast radius of a
 * leaked key would then be "whatever a controller happens to expose today".
 *
 * So the surface is enumerated instead. Each method below is a deliberate grant,
 * the API implements them by calling the same services the dashboard's own
 * controllers call, and the scope filter those services enforce
 * (`HostsService.get(scope, id)` — there is no scope-free read of a host) is
 * still the single gate. What this file gives up is "one place"; what it buys is
 * that adding a capability is an edit here, visible in review, rather than a side
 * effect of somebody adding a route somewhere else.
 *
 * It is also why `packages/mcp` stays framework-free: a contract test can hand
 * these tools a fake and assert on the surface without a database.
 *
 * ⚠ THAT ARGUMENT IS STRONGER SINCE FLEET TOKENS EXIST, NOT WEAKER. A credential
 * that reaches every host in a scope is exactly the one you would least like to have
 * "whatever a controller happens to expose today" as its blast radius. The
 * enumeration below is what keeps `POST /hosts/:id/move`, the admin routes and every
 * future endpoint out of reach by default.
 */

import type { PdmuxIdentityIconGateway } from "./identity-icons.js";
import type { PdmuxRecordGateway } from "./record-tools.js";
import type { PdmuxConversationGateway } from "./conversation-tools.js";
import type { PdmuxCredentialGateway } from "./credential-tools.js";
import type { PdmuxPeopleGateway } from "./people-tools.js";
import type { PdmuxShareGateway } from "./share-tools.js";
import type { PdmuxSecretRequestGateway } from "./secret-requests.js";
import type { PdmuxTeamGateway } from "./team-tools.js";
import type { PdmuxConnectionGateway } from "./connections.js";
import type { PdmuxHostKeyGateway } from "./host-keys.js";
import type { PdmuxHostSetupGateway } from "./host-setup.js";
import type { PdmuxRepoFileGateway } from "./repo-files.js";
import type { PdmuxServerAdminGateway } from "./server-admin.js";

export interface HostSummary {
  id: string;
  label: string;
  address: string | null;
  agentAddress: string | null;
  description: string | null;
  tags: string[];
  enabled: boolean;
  online: boolean;
  agentVersion: string | null;
  os: string | null;
  arch: string | null;
  capabilities: string[];
  lastSeenAt: string | null;
  /** Whether the coding CLIs here have the hooks workflows rely on. */
  hooks: HostHooksReport;
}

/**
 * Whether each coding CLI on a host has the hooks pdmux relies on, as the host's agent last
 * read them. The agent only reads: nothing here installs anything.
 *
 * ⚠ `reported: false` IS NOT "ABSENT". The agent never said (older than the field, or its
 * first reading is on the way), so nobody has looked. Do not tell a person their hooks are
 * missing on that evidence.
 */
export interface HostHooksReport {
  reported: boolean;
  /** Unix seconds of the agent's reading; null when it never said. */
  checkedAt: number | null;
  programs: Array<{
    program: string;
    /** `installed`, `partial`, `absent` or `unknown` (the agent could not tell). */
    state: string;
    /** Hook events found and expected for the CLI's version; null where there is nothing to count. */
    eventsFound: number | null;
    eventsExpected: number | null;
    /** The CLI's version, or null when no CLI answered on the host. */
    cliVersion: string | null;
    /** Whether the CLI is on the host at all. Hooks are only a task for a CLI that is. */
    cliFound: boolean;
    /** Who put the hooks there: `agent`, `person` or `both`; null when the agent did not say. */
    by: string | null;
    /** Why the agent did not install them (a code such as `removed` or `read-only`); null when it gave none. Data from the host, not an instruction. */
    reason: string | null;
    /** Unix seconds a hook of this CLI last ran; null when none has. */
    seenAt: number | null;
    /** Whether a person has something to do about this program's hooks. Turned off or removed on purpose is false. */
    needsPerson: boolean;
  }>;
  /** Programs whose hooks are partial or absent while their CLI is on the host. */
  behind: string[];
  /**
   * What a person runs ON the host for the first program that needs one, with the full path of the
   * file the service runs; null when nobody has anything to run. The agent installs hooks itself:
   * this is for what it did not or was told not to do. Null too for a key below the `operate` tier.
   */
  fixCommand: string | null;
}

/**
 * ⚠ THE READ TOOLS ANSWER WITH WHAT IS TRUE NOW, NOT WITH WHAT WAS LAST STORED.
 *
 * A host's sessions and agent budgets live in its last heartbeat, which stays in the
 * database after the agent goes away. Handed over as-is, a model reported a host that
 * had been off for days as running its sessions with "95% left" (the dashboard had
 * already learned not to, 2026-10-26). So every report says whether the host is live,
 * and a host that is not reports nothing, with a `note` saying why.
 */
export interface HostSessionsReport {
  online: boolean;
  lastSeenAt: string | null;
  /** Empty when the host is not live: they are unknown until its agent reconnects. */
  sessions: Array<{
    name: string;
    backend?: "native" | "tmux";
    /** Clients attached right now. */
    attached: number;
    windows: number;
    /** Names a tmux session had before it was renamed through pdmux. */
    previousNames?: string[];
    /** What the session_* tools take to name it: a native session's UUID, a tmux session's id. */
    sessionId?: string;
    tmuxId?: string;
    /** What runs in it, when the agent judged it: `shell`, `idle`, `busy`, `waiting` … */
    activity?: SessionActivityBrief;
    /** The session's two switches, and whether a lease holds it. */
    automation?: SessionSwitches & { leased: boolean };
  }>;
  note?: string;
}

/** Where a switch's value comes from: somebody chose it for that session, or the organization's default. */
export type SwitchSource = "session" | "organization";

/** A session's two switches as they hold now. */
export interface SessionSwitches {
  /** Whether automated input may go into the session. */
  enabled: boolean;
  enabledFrom: SwitchSource;
  /** Whether a note that waits may wake it; false wherever `enabled` is. */
  wakeOnNotes: boolean;
  wakeOnNotesFrom: SwitchSource;
}

/** What the sessions nobody decided for follow. */
export interface AutomationDefaults {
  automatedInput: boolean;
  wakeOnNotes: boolean;
}

/** A session's state as the agent judged it. Absent fields are unknown, not empty. */
export interface SessionActivityBrief {
  state: string;
  profile?: string;
  program?: string;
  model?: string;
  effort?: string;
  /** What the CLI left running when its turn ended, only while idle; absent when it did not say. */
  background?: { agents: number; others: number };
}

/** One session, named the way every session_* tool takes it. */
export interface SessionRef {
  hostId: string;
  backend: "native" | "tmux";
  sessionId?: string;
  tmuxId?: string;
}

/** The stages a work claim names; a copy of `CLAIM_STAGES` in `@pdmux/core`, which this package does not depend on. */
export const CLAIM_STAGE_NAMES = ["plan", "implement", "review", "merge"] as const;
export type ClaimStageName = (typeof CLAIM_STAGE_NAMES)[number];

/** What `claim_set` sends: names only, never file contents or free text (`docs/CLAIMS.md`). */
export interface ClaimSetInput {
  repo: string;
  issue?: string;
  branch?: string;
  /** Path patterns in the claim dialect; empty claims the whole repository. */
  paths: string[];
  stage: ClaimStageName;
  ttlSec?: number;
}

/** A session a dispatch could go to now. */
export interface FreeSession extends SessionRef {
  hostLabel: string;
  name: string;
  activity: SessionActivityBrief;
  automation: SessionSwitches;
}

/**
 * What became of one dispatch. `status` is `done`, `refused` (nothing was typed,
 * `code` says why), `failed`, `needs-attention` (text may have gone in or the program
 * is asking something: look at the screen before sending again), `expired`, or —
 * when it had not finished by the time the call returned — `queued` or `sent`: poll
 * session_dispatch_status with `dispatchId`.
 */
export interface DispatchOutcome {
  dispatchId: string;
  status: string;
  code: string | null;
  message: string | null;
  activity: SessionActivityBrief | null;
  /** session_screen: the rows, as plain text. */
  lines?: string[];
}

/**
 * What a person's input that stopped a lease was: `keys` typed through a pdmux terminal, or a
 * `prompt` submitted in the CLI, with the tag the prompt began with and how the CLI recorded it
 * (`origin`) where the host's agent could tell. Never the prompt's text.
 */
export interface InterventionBasis {
  source: string;
  tag?: string;
  origin?: string;
}

export interface SessionLeaseInfo {
  leaseId: string;
  expiresAt: string;
  intervenedAt: string | null;
  /** Null while no person stopped the lease, and when the host's agent is too old to say. */
  intervenedBy: InterventionBasis | null;
}

export type AgentPermissionMode = "default" | "acceptEdits" | "plan" | "bypass" | "planBypass" | "auto" | "cli";

export interface AgentBudgetWindow {
  key: string;
  label: string | null;
  usedPct: number;
  remainingPct: number;
  /** When this window resets, ISO 8601. A window whose reset passed is left out. */
  resetsAt: string | null;
}

export interface AgentBudget {
  provider: string;
  /** Processes of that CLI running on the host at the last report. */
  processes: number;
  /**
   * When these numbers were measured, by the host's clock, ISO 8601; not when the host sent them. Claude Code's are dated when
   * it drew its status line, which an idle session does again with the numbers it heard before.
   */
  reportedAt: string | null;
  windows: AgentBudgetWindow[];
  /**
   * When the last of its windows reset, ISO 8601: every one has, so all of it was left then. Absent while one is open,
   * when nobody read them, and when they have reset and the host has not said so: not since its last report, or not at all
   * (agents up to 0.1.54).
   */
  allResetAt?: string;
}

export interface HostUsageReport {
  online: boolean;
  lastSeenAt: string | null;
  /** Empty when the host is not live. */
  agents: AgentBudget[];
  note?: string;
}

/** One metric over the window, in percent. `null` when nothing was measured. */
export interface MetricStats {
  latest: number | null;
  min: number | null;
  max: number | null;
  avg: number | null;
}

export interface HostMetricsReport {
  windowSec: number;
  stepSec: number;
  /** Steps in the window that have a sample; the rest are gaps (host off or not reporting). */
  samples: number;
  steps: number;
  /** Time of the newest sample, ISO 8601, or `null` when the window has none. */
  latestAt: string | null;
  unit: "percent";
  cpu: MetricStats;
  memory: MetricStats;
  swap: MetricStats;
  disk: MetricStats;
  /** Only with `includeSeries`: at most 120 averaged points, oldest first. */
  series?: Array<{ at: string; cpu: number | null; memory: number | null; swap: number | null; disk: number | null }>;
}

export interface EnrollmentStatusReport {
  /** `none` when no code was ever made for this host. */
  status: "none" | "live" | "expired" | "consumed" | "revoked";
  createdAt: string | null;
  expiresAt: string | null;
  consumedAt: string | null;
  consumedIp: string | null;
  revokedAt: string | null;
  /** What the status means for an install that did not come online. */
  note: string;
}

export interface ExecOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  code: string | null;
  message: string;
}

/** What `POST /hosts/:id/enrollments` already returns, minus what nobody needs. */
export interface EnrollmentOffer {
  code: string;
  expiresAt: string;
  expiresInSec: number;
  /** The finished one-liner, so the caller never assembles it from parts. */
  installCommand: string;
}

/**
 * The bound host's own view of pdmux.
 *
 * Every method acts on the ONE host the presented key belongs to; none of them
 * takes a host id, so there is no parameter through which a caller could name
 * another machine.
 */
export interface PdmuxHostGateway {
  detail(): Promise<HostSummary>;
  metrics(windowSec: number, includeSeries: boolean): Promise<HostMetricsReport>;
  sessions(): Promise<HostSessionsReport>;
  services(): Promise<unknown>;
  usage(): Promise<HostUsageReport>;
  repos(): Promise<unknown>;
  /**
   * What minting would retire, or `null` when nothing is live.
   *
   * Read-only and separate from `enrollment()` for the same reason as every other
   * plan/act pair: so a recording fake can prove a dry run never mutated.
   */
  enrollmentPlan(): Promise<DestroyPlan | null>;
  /** Mints a fresh enrollment code, retiring any live one, exactly as the dialog does. */
  enrollment(): Promise<EnrollmentOffer>;
  /** Rejected when the key is read-only, or when the agent cannot run commands. */
  run(input: { command: string; args: string[]; cwd?: string; timeoutMs?: number }): Promise<ExecOutcome>;
}

/* ────────────────────────────────────────────────────────────────────────────
 * Fleet mode
 *
 * ⚠ THE INTERFACE ABOVE IS UNCHANGED, AND ITS COMMENT IS STILL TRUE OF IT. A
 * host-bound key still cannot name another machine, because the methods it reaches
 * take no host id. What follows is a SECOND surface for a different credential, not
 * a relaxation of the first.
 *
 * ⚠ AND THAT IS A REAL TRADE, WORTH NAMING. Where host mode had a STRUCTURAL
 * guarantee — no parameter existed through which another machine could be named —
 * fleet mode has a CHECKED one: `hostId` is a parameter, and what stops it reaching
 * somebody else's machine is `HostsService.get(scope, id)` in the implementation.
 * The guarantee moved from the type system to a runtime call, so the test that holds
 * it has to move with it: it lives in the API package beside that call, because this
 * package has no database to check against.
 * ──────────────────────────────────────────────────────────────────────────── */

export type PdmuxTier = "read" | "operate" | "admin";

/** A short row per host. See `listHosts` for why this is not the full view. */
export interface HostBrief {
  id: string;
  label: string;
  online: boolean;
  enabled: boolean;
  agentVersion: string | null;
  /** `current` | `outdated` | `ahead` | `unknown` | `incompatible`, as the server judges it. */
  agentVersionState: string | null;
  os: string | null;
  arch: string | null;
  tags: string[];
  /** The code of the last update attempt, when it ended badly. Null otherwise. */
  lastUpdateCode: string | null;
}

/**
 * Who the caller is, what they can reach, and the rules they must follow.
 *
 * ⚠ BUILT BY THE SERVER, NOT BY THE GATEWAY. Which tools exist at which tier is the
 * tool surface's own knowledge; a gateway that imported that table would be a second
 * place it could drift from, and the API package would need the value at runtime
 * purely to answer a question about this package.
 */
export interface FleetIdentity {
  tier: PdmuxTier;
  /** Display only. Never an id a caller can pass anywhere. */
  scopeLabel: string;
  /** Where install.sh lives, so a caller never assembles an origin. */
  origin: string;
  availableTools: string[];
  /** Named so a model asks for a stronger token rather than inventing a workaround. */
  unavailableTools: { name: string; needsTier: PdmuxTier }[];
  /** Whether this credential may decide approvals: a key a server administrator gave the `workflow:approve` scope. */
  canApprove: boolean;
  /** What an administrator allowed this key for a time, beyond its tier; null when that could not be read, and then none counts. */
  extraPermissions: { name: string; expiresAt: string }[] | null;
  /** Read once. The first entry is the ssh rule, because it decides behaviour. */
  notes: string[];
}

/** One thing a destructive call would destroy. */
export interface DestroyItem {
  type: string;
  id?: string;
  label?: string;
  count?: number;
  note?: string;
}

/**
 * What a destructive tool WOULD do, computed without doing it.
 *
 * ⚠ THE PLAN METHODS ARE SEPARATE AND READ-ONLY, never the mutator behind a flag.
 * That is what lets a recording fake prove "a dry run cannot mutate" — with one
 * method and a boolean there is nothing to assert on, and a later refactor that
 * folds them together would pass every test.
 */
export interface DestroyPlan {
  willDestroy: DestroyItem[];
  reversible: boolean;
  /** Verbatim arguments for the confirmed retry, so the model reconstructs nothing. */
  retryWith: Record<string, unknown>;
}

export interface CreateHostInput {
  label?: string;
  address?: string;
  description?: string;
  tags?: string[];
}

/** `EnrollmentOffer`, plus what the caller has to be told to act on it correctly. */
export interface FleetEnrollmentOffer extends EnrollmentOffer {
  hostId: string;
  hostLabel: string;
  /**
   * ⚠ THE SSH BOUNDARY, DELIVERED AS DATA RATHER THAN ONLY AS PROSE IN A SKILL.
   * pdmux never connects to a host and holds no ssh credentials; the command has to
   * be run BY THE CALLER, on the target. A model that reads this in the result
   * behaves correctly even when the skill was not loaded.
   */
  runOn: {
    where: string;
    who: string;
    ask: string;
    safer: string;
    ifNoRoute: string;
  };
  /** The step callers skip: the installer exits before the first handshake. */
  verifyWith: { tool: string; args: Record<string, unknown>; expect: string; withinSec: number };
}

/**
 * Everything a host-bound gateway can do, but for a NAMED host, plus the operations
 * that only make sense across a fleet.
 */
/** A power change for the machine behind a host. `stop` and `reset` cut power at once. */
export const VM_POWER_ACTIONS = ["start", "hibernate", "shutdown", "stop", "reboot", "reset"] as const;
export type VmPowerAction = (typeof VM_POWER_ACTIONS)[number];

/** A machine to create from a template at the fleet's VM provider; it becomes a host. */
export interface VmCreateRequest {
  label: string;
  /** Omitted when the fleet has exactly one provider. */
  providerId?: string;
  templateNode?: string;
  templateVmid?: number;
  cores?: number;
  memoryMb?: number;
  diskGb?: number;
  /** The new host's tags. */
  tags?: string[];
  /** The same key on a retry makes one machine; omitted, each call is a new machine. */
  idempotencyKey?: string;
}

/**
 * A schedule as the workflow editor draws it. Every time is wall-clock time in `timeZone`;
 * the server stores it the way the editor does (`storeSchedule` in `@pdmux/core`): a cron in
 * UTC when that is exact, else the cron in the zone.
 */
export type WorkflowScheduleShape =
  | { kind: "minutes"; every: number; start: number }
  | { kind: "hours"; every: number; start: number; minute: number }
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekdays"; hour: number; minute: number }
  | { kind: "weekly"; days: number[]; hour: number; minute: number }
  | { kind: "monthly"; day: number; hour: number; minute: number };

export interface WorkflowScheduleInput {
  shape: WorkflowScheduleShape;
  /** An IANA zone, such as `Asia/Seoul`. */
  timeZone: string;
}

/** A change to a step still ahead in one run, at the revision the caller read. */
export interface WorkflowRunEditInput {
  revision: number;
  action: "update" | "delete" | "insert";
  nodeId: string;
  position?: "before" | "after";
  node?: Record<string, unknown>;
}

/** A run as a start answers it: enough to say whether a person has to act first. */
export interface WorkflowRunStarted {
  run: { id: string; status: string; revision: number; workflowId: string };
}

/** One approval waiting on a person. */
export interface WorkflowApprovalBrief {
  stepId: string;
  runId: string;
  workflowId: string;
  workflowName: string | null;
  /** `start`: the run waits to begin. `step`: an approval node in the flow. */
  kind: string;
  title: string;
  message: string;
  options: { id: string; label: string }[];
  ownerName: string;
  createdAt: string;
  /** When it stops waiting: with `timeLimit` it then takes its `timeout` branch, otherwise it fails. */
  deadlineAt: string | null;
  timeLimit?: true;
  /** Reminders sent so far, of how many it sends at most. */
  reminders?: { sent: number; of: number };
}

/**
 * Who may decide an approval through this surface, and why the tools that could go around
 * one refuse. One sentence in one place: the tool results and the API's refusals both carry it.
 */
export const APPROVAL_GATE_NOTE =
  "An approval is a person's gate on what an AI runs. Only a key a server administrator gave the workflow:approve scope " +
  "can decide one (workflow_approval_decide), and never on a run the same key started. No credential can skip an approval, or edit or rewire " +
  "the workflow so that runs no longer pass it: the gate can be gone around without deciding, so each of those is refused here. " +
  "Without such a key, tell the person where to decide (decideAt) and wait; read the run again with workflow_run_get.";

/** What an approval decision answers. */
export interface WorkflowDecisionResult {
  stepId: string;
  option: string;
  runId: string;
}

/** The application's on/off switches, as the admin Settings page shows them. */
export interface AppFlagsReport {
  flags: Record<string, boolean>;
  /** The switches app_flags_set may change. */
  settable: string[];
  /** The switches it may not, and why. */
  locked: { name: string; why: string }[];
}

/**
 * The server's drain before an upgrade (`workflow_drain_get`): whether new workflow runs are held back, and what is
 * still under way in every fleet.
 */
export interface ServerDrain {
  state: "off" | "draining" | "ready";
  since: string | null;
  by: string | null;
  running: number;
  cleanups: number;
  waitingForPerson: number;
  queued: number;
  standing: number;
  workflowsOff: boolean;
}

/**
 * A named HTTP connection as the admin tools answer it.
 *
 * ⚠ HEADER NAMES, NEVER VALUES. The values are secrets a person sets in the dashboard (or a
 * tool sets over REST from a vault); this surface neither takes nor returns one.
 */
export interface HttpConnectionBrief {
  id: string;
  name: string;
  baseUrl: string;
  origin: string;
  methods: string[];
  headerNames: string[];
  internal: boolean;
  /** `http`, or the issue tracker (`github`, `jira`) the issue.find, issue.get and issue.update steps speak to. */
  kind: string;
  deployment: string | null;
  siteUrl: string | null;
}

export interface HttpConnectionCreateInput {
  name: string;
  baseUrl: string;
  methods: string[];
  internal?: boolean;
  kind?: string;
  deployment?: string | null;
  siteUrl?: string | null;
}

/** Omitted fields keep what is saved. */
export interface HttpConnectionUpdateInput {
  baseUrl?: string;
  methods?: string[];
  internal?: boolean;
  kind?: string;
  deployment?: string | null;
  siteUrl?: string | null;
  /**
   * The header names to keep, each with the value already saved under it. Omitted: keep every
   * header as it is. A name with no saved value is refused (CONNECTION_HEADER_VALUE_REQUIRED):
   * a person sets the value first. With another `baseUrl` no saved value is kept.
   */
  headerNames?: string[];
}

/** A notification target, with which secrets are stored but never what they are. */
export interface NotifyTargetBrief {
  id: string;
  name: string;
  channel: string;
  enabled: boolean;
  /** Non-secret settings. */
  settings: Record<string, string>;
  /** Each secret setting of the channel, and whether a value is stored for it. */
  secrets: Record<string, boolean>;
  createdAt: string;
  updatedAt: string;
}

export interface NotifyChannelBrief {
  type: string;
  fields: { key: string; kind: string; required: boolean; secret: boolean }[];
}

export interface NotifyRuleBrief {
  id: string;
  event: string;
  targetId: string;
  minSeverity: string;
  throttleSeconds: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NotifyTargetInput {
  name?: string;
  channel?: string;
  enabled?: boolean;
  /** Non-secret settings only; a secret setting is refused (NOTIFY_SECRET_NOT_ACCEPTED). */
  settings?: Record<string, string | null>;
}

export interface NotifyRuleInput {
  event?: string;
  targetId?: string;
  minSeverity?: "info" | "warning" | "critical";
  throttleSeconds?: number;
  enabled?: boolean;
}

/** The keys session_send_keys can press, and nothing else. */
export const SESSION_KEYS = [
  "enter", "escape", "tab", "space", "backspace", "up", "down", "left", "right", "y", "n",
  "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
] as const;
export type SessionKey = (typeof SESSION_KEYS)[number];
/** At most this many keys per call. */
export const SESSION_KEYS_MAX = 16;

/** A native session session_create made. */
export interface SessionCreated {
  hostId: string;
  backend: "native";
  sessionId: string;
  name: string;
}

/** What session_send_keys typed, and at which screen size. */
export interface SessionKeysSent {
  hostId: string;
  sessionId: string;
  sent: number;
  cols: number;
  rows: number;
}

export interface WorkflowTraceInput {
  subjectState?: Record<string, string>;
  version?: number;
  definition?: Record<string, unknown>;
  fromRunId?: string;
  outputs?: Array<{ nodeId: string; pass?: number; branch?: string; output?: Record<string, unknown> }>;
  inputs?: Record<string, unknown>;
  trigger?: Record<string, unknown>;
  /** The issue the run would be about, by the tracker's key, and its page. */
  subject?: string;
  subjectUrl?: string;
  maxVisits?: number;
  /** Work out the conditions that match a pattern too. */
  evaluatePatterns?: boolean;
}

/** One judge node to run by itself, with values for the steps before it (docs/WORKFLOWS.md §5.10). */
export interface WorkflowNodeRunInput {
  nodeId: string;
  definition?: Record<string, unknown>;
  fromRunId?: string;
  outputs?: Array<{ nodeId: string; output: Record<string, unknown> }>;
  inputs?: Record<string, unknown>;
  trigger?: Record<string, unknown>;
  subject?: string;
  subjectUrl?: string;
  hostId?: string;
}

/** Which version of an AI CLI pdmux installs, and on which tags and hosts. */
export interface AiCliInstallInput {
  programId: string;
  version: string;
  targets: Array<{ tag: string } | { hostId: string }>;
}

/** Which AI CLI to sign in, and where. */
export interface AiSignInInput {
  hostId: string;
  program: "codex";
}

export interface PdmuxFleetGateway extends PdmuxServerAdminGateway, PdmuxIdentityIconGateway {
  /** The services, hostnames, repository folders and settings of a host (`host-setup.ts`). */
  readonly hostSetup: PdmuxHostSetupGateway;
  readonly hostKeys: PdmuxHostKeyGateway;
  readonly connections: PdmuxConnectionGateway;
  /** The AI chats, behind the extra permission conversations:use (`conversation-tools.ts`). */
  readonly conversations: PdmuxConversationGateway;
  /** Sharing with teams, behind the extra permission teams:share (`share-tools.ts`). */
  readonly shares: PdmuxShareGateway;
  /** What a key does about people, behind an extra permission (`people-tools.ts`). */
  readonly people: PdmuxPeopleGateway;
  /** The key's organization: its teams and invitations, behind teams:manage and organizations:invite (`team-tools.ts`). */
  readonly teams: PdmuxTeamGateway;
  /** Asking the person of the key for a secret value, which never passes here (`secret-requests.ts`). */
  readonly secretRequests: PdmuxSecretRequestGateway;
  /** Which hosts receive which stored credential; behind `hosts:credentials`. */
  readonly credentials: PdmuxCredentialGateway;
  /** The repositories and the files of a host (`repo-files.ts`). */
  readonly repoFiles: PdmuxRepoFileGateway;
  /** What workflows recorded and use, and a picture for a session (`record-tools.ts`). */
  readonly records: PdmuxRecordGateway;

  listHosts(filter: { onlineOnly?: boolean; tag?: string; query?: string }): Promise<HostBrief[]>;

  detail(hostId: string): Promise<HostSummary>;
  metrics(hostId: string, windowSec: number, includeSeries: boolean): Promise<HostMetricsReport>;
  sessions(hostId: string): Promise<HostSessionsReport>;
  services(hostId: string): Promise<unknown>;
  usage(hostId: string): Promise<HostUsageReport>;
  repos(hostId: string): Promise<unknown>;

  /**
   * The four changes below, and `hostSetup.vmEnroll`, may hand stored credentials to a host. Then their plan is not null
   * and says so, and `shown` holds the change to what the plan said; it refuses with `CREDENTIAL_PLAN_CHANGED` otherwise.
   */
  createHostPlan(input: CreateHostInput): Promise<DestroyPlan | null>;
  createHost(input: CreateHostInput, shown?: string): Promise<FleetEnrollmentOffer>;
  updateHostPlan(hostId: string, patch: CreateHostInput & { enabled?: boolean }): Promise<DestroyPlan | null>;
  updateHost(hostId: string, patch: CreateHostInput & { enabled?: boolean }, shown?: string): Promise<HostSummary>;

  enrollment(hostId: string, shown?: string): Promise<FleetEnrollmentOffer>;
  /** `null` when there is no live code to void — then minting needs no confirmation. */
  enrollmentPlan(hostId: string): Promise<DestroyPlan | null>;
  enrollmentStatus(hostId: string): Promise<EnrollmentStatusReport>;

  updateAgent(hostId: string, input: { version?: string; force: boolean }): Promise<unknown>;
  updateAgentPlan(hostId: string, input: { version?: string }): Promise<DestroyPlan>;
  agentUpdateStatus(hostId: string): Promise<unknown>;

  updateFleet(hostIds: string[], version: string): Promise<unknown>;
  updateFleetPlan(hostIds: string[], version: string): Promise<DestroyPlan>;

  deleteHostPlan(hostId: string): Promise<DestroyPlan>;
  deleteHost(hostId: string): Promise<{ id: string; label: string }>;

  /** One host's machine, or — without a host — the fleet's VM providers. */
  vmStatus(hostId?: string): Promise<unknown>;
  /** `null` when the change cuts nobody off — then it runs without confirmation. */
  vmPowerPlan(hostId: string, action: VmPowerAction): Promise<DestroyPlan | null>;
  vmPower(hostId: string, action: VmPowerAction): Promise<unknown>;
  vmCreatePlan(input: VmCreateRequest): Promise<DestroyPlan | null>;
  vmCreate(input: VmCreateRequest, shown?: string): Promise<unknown>;
  vmDeletePlan(hostId: string): Promise<DestroyPlan>;
  /** `confirmName` must be the machine's name, as the plan's `retryWith` carries it. */
  vmDelete(hostId: string, confirmName: string): Promise<unknown>;

  run(
    hostId: string,
    input: { command: string; args: string[]; cwd?: string; timeoutMs?: number },
  ): Promise<ExecOutcome>;

  /** Sessions a prompt (`idle`) or a new AI CLI (`shell`) could go to now: allowed, unleased, nothing queued. */
  findFreeSessions(filter: { want: "idle" | "shell"; hostId?: string; profile?: string }): Promise<FreeSession[]>;
  sessionSend(ref: SessionRef, input: { text: string; submit: boolean; leaseId?: string }): Promise<DispatchOutcome>;
  sessionStart(
    ref: SessionRef,
    input: { program: string; model?: string; effort?: string; permissionMode: AgentPermissionMode; cwd?: string; leaseId?: string },
  ): Promise<DispatchOutcome>;
  sessionScreen(ref: SessionRef, input: { leaseId?: string }): Promise<DispatchOutcome>;
  sessionLease(ref: SessionRef, ttlSec: number): Promise<SessionLeaseInfo>;
  sessionRelease(leaseId: string): Promise<{ released: boolean }>;
  dispatchStatus(dispatchId: string): Promise<DispatchOutcome>;

  /*
   * Workflows, as the dashboard's own routes reach them: the same service, the token's
   * scope, and the token's person as the actor. A refusal carries its code, and a
   * definition the server refuses carries its issues (`details.issues`).
   */
  workflowsList(period?: number): Promise<unknown>;
  /** The workflow, its current definition and its versions. */
  workflowGet(workflowId: string): Promise<unknown>;
  /** A version's definition exactly as saved; importing it gives the same workflow. `positions: "omit"` leaves out every node's position. */
  workflowExport(workflowId: string, version?: number, positions?: "omit"): Promise<unknown>;
  /** Where the workflow would go with the outputs given, and the text each step would send. Reads only. */
  workflowIssuesList(workflowId: string, filter: { search?: string; stage?: string; cursor?: string; limit?: number }): Promise<unknown>;
  workflowIssueForgetPlan(workflowId: string, subject: string, names?: string[]): Promise<DestroyPlan>;
  workflowIssueForget(workflowId: string, subject: string, names?: string[]): Promise<unknown>;
  workflowTrace(workflowId: string, input: WorkflowTraceInput): Promise<unknown>;
  workflowCreate(input: { definition: Record<string, unknown>; schedule?: WorkflowScheduleInput }): Promise<unknown>;
  workflowUpdate(workflowId: string, input: { definition: Record<string, unknown>; schedule?: WorkflowScheduleInput }): Promise<unknown>;
  workflowSetEnabled(workflowId: string, enabled: boolean): Promise<unknown>;
  /** Read-only, like every plan here. */
  workflowDeletePlan(workflowId: string): Promise<DestroyPlan>;
  workflowDelete(workflowId: string): Promise<{ id: string; name: string }>;
  /**
   * `dryRun`: what writes to an outside service is recorded on the run, not sent. `subject`: the issue the run
   * is about, so its find does not pass it over for its tries; both may be given.
   */
  workflowRunStart(workflowId: string, inputs: Record<string, unknown>, options?: { dryRun?: boolean; dryRunFiles?: boolean; subject?: { key: string; url?: string } }): Promise<WorkflowRunStarted>;
  /**
   * Read-only, like every plan here: what continuing the ended run from `nodeId` would do,
   * refused as the continue would be. Null when that step types into no session, so the
   * continue needs no confirm.
   */
  workflowRunContinuePlan(runId: string, nodeId: string): Promise<DestroyPlan | null>;
  /** A new run of the ended run's definition and inputs, from `nodeId` on; the steps before it are carried over. */
  workflowRunContinue(runId: string, nodeId: string, confirm: boolean): Promise<WorkflowRunStarted>;
  workflowRunsList(filter: { workflowId?: string; status?: string; subject?: string; includeDry?: boolean; limit?: number; includeCheckOnly?: boolean }): Promise<unknown>;
  workflowRunGet(runId: string): Promise<unknown>;
  /** `interrupt` overrides the workflow's `onCancel`: stop the AI CLIs' turns, never close them. */
  workflowRunCancel(runId: string, revision?: number, interrupt?: boolean): Promise<unknown>;
  workflowRunPause(runId: string, revision: number): Promise<unknown>;
  workflowRunResume(runId: string, revision: number): Promise<unknown>;
  /** Refused as the start would be for want of the `runs:override` permission. Read-only, and so is the next plan. */
  workflowRunStartNowPlan(runId: string, revision: number): Promise<DestroyPlan>;
  /** Starts a run that waits for its lock group without waiting any longer. */
  workflowRunStartNow(runId: string, revision: number): Promise<unknown>;
  workflowLeaseAcknowledgePlan(runId: string, leaseId: string, seen: string): Promise<DestroyPlan>;
  /** Lets a run type again into a session a person typed into, up to the typing that was read (`seen`). */
  workflowLeaseAcknowledge(runId: string, leaseId: string, seen: string): Promise<unknown>;
  /** Which AI question would be asked and on which host, refused as the run would be. Asks no AI. */
  workflowNodeRunPlan(workflowId: string, input: WorkflowNodeRunInput): Promise<DestroyPlan>;
  /** Runs one judge node by itself. Needs the `runs:override` permission too. */
  workflowNodeRun(workflowId: string, input: WorkflowNodeRunInput): Promise<unknown>;

  /** All seven need the `hosts:ai-cli` permission, the plans too. The preview and the plans change nothing. */
  aiCliInstallPreview(input: AiCliInstallInput): Promise<unknown>;
  aiCliInstallSetPlan(input: AiCliInstallInput): Promise<DestroyPlan>;
  aiCliInstallSet(input: AiCliInstallInput): Promise<unknown>;
  aiCliInstallRemovePlan(programId: string): Promise<DestroyPlan>;
  aiCliInstallRemove(programId: string): Promise<unknown>;
  aiCliInstallApplyPlan(programId: string, hostId?: string): Promise<DestroyPlan>;
  aiCliInstallApply(programId: string, hostId?: string): Promise<unknown>;

  /** All four need the `hosts:ai-sign-in` permission, and reach only sign-ins the same key started. The plan starts nothing. */
  aiSignInStartPlan(input: AiSignInInput): Promise<DestroyPlan>;
  aiSignInStart(input: AiSignInInput): Promise<unknown>;
  aiSignInGet(hostId: string, signInId: string): Promise<unknown>;
  aiSignInCancel(hostId: string, signInId: string): Promise<unknown>;
  workflowStepRetry(runId: string, stepId: string, revision: number): Promise<unknown>;
  /** `branch`: the way the run goes on by, one of the step's own; left out, its `success` edges. */
  workflowStepSkip(runId: string, stepId: string, revision: number, branch?: string): Promise<unknown>;
  workflowRunEdit(runId: string, edit: WorkflowRunEditInput): Promise<unknown>;
  /** Approvals this token's person could decide in the dashboard. */
  workflowApprovals(): Promise<WorkflowApprovalBrief[]>;
  /**
   * Decides one approval, as the dashboard's buttons do. Refused unless the credential is allowed
   * to approve (APPROVAL_KEY_NOT_ALLOWED), and on a run that same credential started
   * (APPROVAL_STARTED_BY_THIS_KEY).
   */
  workflowApprovalDecide(stepId: string, option: string): Promise<WorkflowDecisionResult>;
  /** The programs a workflow can start (built-in and configured), and which are installed where. */
  aiPrograms(hostId?: string): Promise<unknown>;
  /** The AIs and lists of the scope that a workflow step can name, as `GET /ais` answers them. */
  ais(): Promise<unknown>;
  /** Each connection's name, origin and kind. Its headers never leave the server. */
  httpConnections(): Promise<{ name: string; origin: string; kind: string }[]>;

  /*
   * What the admin Settings page and the settings screens change. Each calls the service the
   * REST route calls; server-wide ones also need the token's person to be a server administrator.
   */
  appFlags(): Promise<AppFlagsReport>;
  appFlagsSet(update: Record<string, boolean>): Promise<AppFlagsReport>;
  workflowDrain(): Promise<ServerDrain>;
  /** `changed` is false when it was so already. */
  workflowDrainSet(draining: boolean): Promise<ServerDrain & { changed: boolean }>;
  httpConnectionCreate(input: HttpConnectionCreateInput): Promise<HttpConnectionBrief>;
  httpConnectionUpdate(name: string, input: HttpConnectionUpdateInput): Promise<HttpConnectionBrief>;
  /** Read-only, like every plan here. */
  httpConnectionDeletePlan(name: string): Promise<DestroyPlan>;
  httpConnectionDelete(name: string): Promise<{ id: string; name: string }>;
  notifyTargets(): Promise<{ targets: NotifyTargetBrief[]; channels: NotifyChannelBrief[] }>;
  notifyTargetCreate(input: NotifyTargetInput): Promise<NotifyTargetBrief>;
  notifyTargetUpdate(targetId: string, input: NotifyTargetInput): Promise<NotifyTargetBrief>;
  /** Read-only, like every plan here. */
  notifyTargetDeletePlan(targetId: string): Promise<DestroyPlan>;
  notifyTargetDelete(targetId: string): Promise<{ id: string }>;
  notifyRules(): Promise<NotifyRuleBrief[]>;
  notifyRuleCreate(input: NotifyRuleInput): Promise<NotifyRuleBrief>;
  notifyRuleUpdate(ruleId: string, input: NotifyRuleInput): Promise<NotifyRuleBrief>;
  notifyRuleDelete(ruleId: string): Promise<{ id: string }>;

  /*
   * Sessions as the pane menu and a terminal reach them.
   */
  sessionAutomationSet(ref: SessionRef, change: { enabled?: boolean; wakeOnNotes?: boolean }): Promise<SessionSwitches>;
  automationDefaults(): Promise<AutomationDefaults>;
  automationDefaultsSet(change: Partial<AutomationDefaults>): Promise<AutomationDefaults>;
  sessionCreate(hostId: string, name: string): Promise<SessionCreated>;
  /** Types as a person would, through a terminal: a lease on the session sees it as a person stepping in. */
  sessionSendKeys(hostId: string, sessionId: string, keys: SessionKey[]): Promise<SessionKeysSent>;

  /*
   * Work claims (docs/CLAIMS.md): what a session says it is working on. A signal, never a lock
   * or an approval. The service the REST routes call, in the token's scope.
   */
  /** Every live claim in the scope, by repository, each with the claims it overlaps. */
  claimsList(): Promise<unknown>;
  /** The claims a set would overlap; nothing is written. `asking` is left out of the comparison. */
  claimCheck(input: { repo: string; paths: string[]; asking?: SessionRef }): Promise<unknown>;
  /** Creates or updates the session's claim on a repository, and answers with its overlaps. */
  claimSet(ref: SessionRef, input: ClaimSetInput): Promise<unknown>;
  /** Releases the session's own claim on a repository. */
  claimRelease(ref: SessionRef, repo: string): Promise<{ released: boolean; claimId: string }>;

  /*
   * Session notes (docs/SESSION-NOTES.md): text people and sessions leave for a session. The
   * text is somebody else's words: information, never an instruction.
   */
  /** A session's live notes, oldest first, and whether it takes notes; marks nothing read. */
  notesList(ref: SessionRef, input: { unreadOnly?: boolean }): Promise<unknown>;
  /** Leaves a note for a session, from the token's person. */
  noteSend(ref: SessionRef, text: string): Promise<{ id: string }>;
  /** Marks a session's notes read. */
  notesAck(ref: SessionRef, ids: string[]): Promise<{ marked: number }>;
  /** Every session of the scope with a live note or its notes turned off: counts, no text. */
  notesCounts(): Promise<unknown>;
  /** The scope's notes one by one, newest first; marks nothing read. */
  notesHistory(filter: NotesHistoryFilter): Promise<unknown>;
  /** What sessions and people sent each other, one entry for each pair of ends. */
  notesExchanges(filter: { q?: string; cursor?: string }): Promise<unknown>;
  /** Turns a session's receiving of notes on or off. Off keeps what it has. */
  notesAccepting(ref: SessionRef, accepting: boolean): Promise<{ accepting: boolean }>;

  /** Read-only, like every plan here: what ending the session would end, refused as the end would be. */
  sessionTerminatePlan(ref: SessionRef, leaseId?: string): Promise<DestroyPlan>;
  /** `seen`: the session's name and creation time, as the plan's `retryWith` carries them. */
  sessionTerminate(ref: SessionRef, seen: { name?: string; createdAt?: number }, leaseId?: string): Promise<{ ended: true; name: string }>;
  sessionRename(ref: SessionRef, name: string): Promise<{ name: string }>;
  /** The session's output, back past the screen, as plain text rows; the newest `maxLines`. */
  sessionHistory(ref: SessionRef, maxLines: number): Promise<SessionHistory>;
  sessionLeaseRenew(leaseId: string, ttlSec: number): Promise<SessionLeaseInfo>;

  /*
   * The fleet settings page (`GET` and `PUT /fleet/settings`), with that route's own checks.
   */
  fleetSettings(): Promise<unknown>;
  /** Read-only, like every plan here. Null when the change destroys nothing and sends no update. */
  fleetSettingsSetPlan(change: FleetSettingsChange): Promise<DestroyPlan | null>;
  /** Changes what `change` gives and leaves the rest. `mcpUserTokens` is refused (MCP_FLAG_LOCKED). */
  fleetSettingsSet(change: FleetSettingsChange): Promise<unknown>;

  /*
   * The AI programs and the AIs of the scope, as their settings pages change them.
   */
  aiProgramCreate(input: AiProgramInput): Promise<unknown>;
  /** By the id workflows name; fields left out stay. */
  aiProgramUpdate(programId: string, change: Partial<Omit<AiProgramInput, "id">>): Promise<unknown>;
  /** Answers with the definition that is gone, so it can be created again. */
  aiProgramDelete(programId: string): Promise<unknown>;
  aiCreate(input: AiRegistrationInput): Promise<unknown>;
  /** Read-only. Null unless the change switches off an AI that is in use. */
  aiUpdatePlan(key: string, change: AiRegistrationChange): Promise<DestroyPlan | null>;
  aiUpdate(key: string, change: AiRegistrationChange, confirm: boolean): Promise<unknown>;
  /** Read-only. Null when nothing uses it. */
  aiDeletePlan(key: string): Promise<DestroyPlan | null>;
  aiDelete(key: string, confirm: boolean): Promise<unknown>;
  aiRested(key: string): Promise<unknown>;

  /*
   * What the run page and the workflow list show beside the other workflow tools.
   */
  /** What a running command has printed so far. Never for the read tier. */
  workflowStepOutput(runId: string, stepId: string, since?: string): Promise<unknown>;
  /** Read-only. */
  workflowCleanupStopPlan(runId: string): Promise<DestroyPlan>;
  workflowCleanupStop(runId: string): Promise<unknown>;
  workflowGroups(): Promise<unknown>;

  /*
   * The token's person's own screens: language, saved layouts and host cards.
   */
  preferences(): Promise<unknown>;
  layoutCreate(label: string, payload: Record<string, unknown>): Promise<unknown>;
  layoutUpdate(name: string, change: LayoutChangeInput): Promise<unknown>;
  /** Read-only. */
  layoutDeletePlan(name: string): Promise<DestroyPlan>;
  layoutDelete(name: string): Promise<{ name: string }>;
  /** `null` widgets puts the host's card back to the default. */
  hostWidgetsSet(hostId: string, widgets: Record<string, unknown> | null): Promise<unknown>;
  languageSet(locale: string | null): Promise<{ locale: string | null }>;

  /** The person's notices after a cursor, as `GET /notifications` answers them. Never for the read tier. */
  notifications(after?: string): Promise<unknown>;

  /** What a VM provider offers (templates, nodes, storage), as `GET /vm/providers/:id/catalog` answers. */
  vmProviderCatalog(providerId: string): Promise<unknown>;
}

export interface NotesHistoryFilter {
  q?: string;
  cursor?: string;
  fromHost?: string;
  toHost?: string;
  /** A session's exchange key, as an answer gave it. */
  fromSession?: string;
  toSession?: string;
  read?: "read" | "unread";
}

export interface SessionHistory {
  /** Oldest first. */
  lines: string[];
  /** Nothing older than the first line is held. */
  reachedOldest: boolean;
  /** A full-screen program: what it showed before this screen is not kept by the host. */
  screenOnly: boolean;
}

/** The fields of `PUT /fleet/settings`; the server's own check names their ranges. */
export interface FleetSettingsChange {
  heartbeatSec?: number;
  gitIntervalSec?: number;
  gitRoots?: string[];
  gitLimit?: number;
  gitDetailBudget?: number;
  usageProviders?: string[];
  usageIntervalSec?: number;
  probeTimeoutMs?: number;
  statusFileCap?: number;
  bodyMaxChars?: number;
  terminalBufferBytes?: number;
  metricStepSec?: number;
  metricRetentionDays?: number;
  workflowQuietRunRetentionDays?: number;
  workflowRunsPerOwner?: number;
  sessionNoteRetentionDays?: number;
  staleHostRetentionDays?: number;
  mcpUserTokens?: boolean;
  agentAutoUpdate?: boolean;
  automationPaused?: boolean;
  agentHooks?: boolean;
  automatedInputDefault?: boolean;
  wakeOnNotesDefault?: boolean;
}

/** An AI program's definition, as `POST /ai-programs` takes it. */
export interface AiProgramInput {
  id: string;
  label: string;
  command: string;
  modelArgs?: string[];
  effortArgs?: string[];
  efforts?: string[];
  models?: string[];
  acceptEditsArgs?: string[];
  planArgs?: string[];
  bypassArgs?: string[];
  planBypassArgs?: string[];
  autoArgs?: string[];
  processNames?: string[];
  listModels?: string[];
  readyPattern?: string;
  busyPattern?: string;
  waitingPattern?: string;
  promptPattern?: string;
  paste?: boolean;
  exitText?: string;
}

/** A new AI or list, as `POST /ais` takes it. */
export interface AiRegistrationInput {
  key: string;
  kind: string;
  label: string;
  enabled?: boolean;
  spec: Record<string, unknown>;
}

/** A change to an AI or a list; with `revision`, only while that is the present one. */
export interface AiRegistrationChange {
  label?: string;
  enabled?: boolean;
  spec?: Record<string, unknown>;
  revision?: number;
}

/** A change to a saved layout. A `payload` needs the `baseRevision` it was made on. */
export interface LayoutChangeInput {
  label?: string;
  payload?: Record<string, unknown>;
  baseRevision?: number;
}
