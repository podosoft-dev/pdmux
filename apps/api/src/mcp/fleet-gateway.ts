import type {
  AdminSessionsQuery,
  AdminUsersQuery,
  AuditLogsQuery,
  NotifierConfigChange,
  NotifierDeliveriesQuery,
  AutomationDefaults,
  AgentPermissionMode,
  AppFlagsReport,
  ClaimSetInput,
  CreateHostInput,
  DestroyPlan,
  DispatchOutcome,
  FreeSession,
  SessionLeaseInfo,
  SessionHistory,
  NotesHistoryFilter,
  SessionRef,
  SessionSwitches,
  EnrollmentStatusReport,
  ExecOutcome,
  FleetEnrollmentOffer,
  HostBrief,
  HostMetricsReport,
  HostSessionsReport,
  HostSummary,
  HostUsageReport,
  HttpConnectionBrief,
  HttpConnectionCreateInput,
  HttpConnectionUpdateInput,
  NotifyChannelBrief,
  NotifyRuleBrief,
  NotifyRuleInput,
  NotifyTargetBrief,
  NotifyTargetInput,
  PdmuxFleetGateway,
  PdmuxHostSetupGateway,
  PdmuxHostKeyGateway,
  PdmuxConnectionGateway,
  PdmuxRepoFileGateway,
  PdmuxTier,
  ServerDrain,
  VmCreateRequest,
  SessionCreated,
  SessionKey,
  SessionKeysSent,
  VmLinkInput,
  VmPowerAction,
  WorkflowApprovalBrief,
  WorkflowDecisionResult,
  WorkflowRunEditInput,
  WorkflowRunStarted,
  WorkflowScheduleInput,
  AiCliInstallInput,
  AiSignInInput,
  PdmuxConversationGateway,
  PdmuxRecordGateway,
  PdmuxCredentialGateway,
  PdmuxShareGateway,
  PdmuxPeopleGateway,
  PdmuxSecretRequestGateway,
  PdmuxTeamGateway,
  WorkflowNodeRunInput,
  WorkflowTraceInput,
  AiProgramInput,
  AiRegistrationChange,
  AiRegistrationInput,
  FleetSettingsChange,
  LayoutChangeInput,
  IdentityIconBrief,
  IdentityIconTheme,
} from "@pdmux/mcp";
import type { MuxSession } from "@pdmux/protocol";
import type { AiProgramSpec } from "@pdmux/core";
import type { AgentRegistryService } from "../agents/agent-registry.service";
import type { LiveOutputs } from "../agents/live-output";
import { normalizeUserLocale } from "../auth/account-locale";
import { AiProgramDto } from "../ai-programs/dto/ai-program.dto";
import type { AiProgramView } from "../ai-programs/ai-programs.service";
import { UpdateFleetSettingsDto } from "../fleet/dto/update-fleet-settings.dto";
import type { PersonalFeed } from "../notifications/personal-feed";
import { DEFAULT_LAYOUT_NAME, layoutLabel, type LayoutView, type PrefsService } from "../prefs/prefs.service";
import { liveStepView, type LiveStepView } from "../workflows/live-step";
import { aiUseItems, fleetSettingsLosses } from "./destroy-items";
import { layoutInScope } from "./layout-scope";
import { assertStorable } from "../common/text-cut";
import { hooksForTier, hostHooksReport } from "./host-hooks-report";
import {
  changeNotifierConfig,
  changeSiteSettings,
  type FleetServerAdminTools,
  listAgentAuthFailures,
  listAuditLogs,
  listDeliveries,
  listSessions,
  listUsers,
  readAuthConfig,
  readNotifierConfig,
  readSiteSettings,
  sendNotifierTest,
  testNotifyTarget,
} from "./server-admin-tools";
import type { IdentityIconsService } from "../identity-icons/identity-icons.service";
import { ApiRecordTools, type FleetPictureTools, type StepConversationTools, type ToolBudget } from "./record-tools";
import { cutText, historyText, isTimeZone, parseAnsiLines, startAsksNothing, storeSchedule, textLength, withoutPositions, REPLACEABLE_ICON_KEYS } from "@pdmux/core";

import { AgentEnrollmentsService } from "../agents/agent-enrollments.service";
import { AgentExecService } from "../agents/agent-exec.service";
import { AgentUpdateService } from "../agents/agent-update.service";
import { GitService } from "../git/git.service";
import { HostServicesService } from "../hosts/host-services.service";
import { HostsService } from "../hosts/hosts.service";
import { MetricsService } from "../metrics/metrics.service";
import { KEPT_AS_CHOICE } from "../automation/carried-choices";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import type { SessionDispatchService } from "../automation/session-dispatch.service";
import { sessionKeyOf } from "../automation/session-dispatch.service";
import { sessionIdOf, sessionKeyFrom } from "../terminal/session-id";
import type { AuthSession } from "../auth/auth.service";
import type { TerminalMuxController } from "../terminal/terminal-mux.controller";
import { chosenFirst, freeSessions } from "../automation/session-pool";
import { assertSwitchChange, type SwitchCaller } from "../automation/session-switches";
import { AppException } from "../common/app-exception";
import { assertContinueKeepsGate, assertRunEditKeepsGate, assertSaveKeepsGate, skipRefusal } from "./approval-doors";
import { approvalKeyNotAllowed, ENABLE_NOTE, enableKeyNotAllowed, GATE_REFUSALS } from "./approval-right";
import type { AiCliInstallsService } from "../ai-cli-installs/ai-cli-installs.service";
import type { AiProgramsService } from "../ai-programs/ai-programs.service";
import type { WorkflowAisService } from "../ais/workflow-ais.service";
import type { ClaimsService } from "../claims/claims.service";
import type { SessionNotesService } from "../notes/session-notes.service";
import { dto } from "../common/dto";
import type { FleetSettings } from "../fleet/fleet-settings";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import { HttpConnectionDto } from "../http-connections/dto/http-connection.dto";
import type { ConnectionCaller, HttpConnectionsService, HttpConnectionView } from "../http-connections/http-connections.service";
import type { NotifyService, TargetView } from "../notify/notify-service";
import { APP_FLAG_DEFAULTS } from "../settings/app-flags";
import { KEY_FLAGS, LOCKED_FLAGS, settableFlags } from "../settings/person-only-settings";
import { flagUpdate, type SettingsService } from "../settings/settings.service";
import type { HeadlessTerminal } from "../terminal/headless-terminal";
import type { WorkflowRunStatus } from "../workflows/workflow.entity";
import { approvalForReadKey, definitionForReadKey, runForReadKey, runsForReader, workflowForReadKey } from "../workflows/run-redaction";
import { runForReader, type WorkflowActor, type WorkflowsService } from "../workflows/workflows.service";
import { readsHostPaths } from "../hosts/host-view";
import type { WorkflowDrain } from "../workflows/workflow-drain";
import { assertNodeRunHost, TRIGGER_WITHHELD, type NodeRunInput } from "../workflows/node-run";
import { assertTraceCaller, MCP_TRACE_METER, subjectGiven, traceGivenOf } from "../workflows/trace-input";
import { AI_CLI_NEEDS_PERSON, type CredentialGranter, granterOf, SIGN_IN_NEEDS_PERSON, type SignInCaller } from "../fleet/credential-grant";
import type { AiCliReadiness } from "../ai-cli-installs/ai-cli-readiness";
import type { DeviceSignIns, SignInView } from "../host-credentials/device-sign-ins";
import type { KeyInvitationsService } from "../people/key-invitations.service";
import type { KeyTeamsService } from "../people/key-teams.service";
import type { SecretRequestsService } from "../secret-requests/secret-requests.service";
import type { SharesService } from "../shares/shares.service";
import type { PeopleService } from "../people/people.service";
import { ApiCredentialTools, credentialItems, effectsAudit, expecting, type FleetCredentialTools, listening } from "./credential-tools";
import { keySession } from "./key-session";
import { ProductLogger } from "../logging/product-logger";
import { ApiConnectionTools, type FleetCloudflareTools, type FleetVmProviderTools } from "./connection-tools";
import { ApiHostKeyTools, type FleetHostKeyDeps } from "./host-key-tools";
import { ApiShareTools } from "./share-tools";
import { ApiSecretRequestTools } from "./secret-request-tools";
import { ApiTeamTools } from "./team-tools";
import { ApiConversationTools, type FleetConversationTools } from "./conversation-tools";
import { permissionAudit, type HeldPermission, type KeyPermission, type PermissionRefusal } from "../key-permissions/key-permissions.service";
import type { McpAuthorityService } from "./mcp-authority.service";
import { activityBrief, enrollmentReport, metricsReport, sessionsReport, sessionSwitches, usageReport } from "./host-reports";

/** How long a session tool waits for its outcome before answering with the dispatch id. */
const SESSION_TOOL_WAIT_MS = 20_000;

export type FleetSessionTools = Pick<
  SessionDispatchService,
  "submit" | "waitFor" | "get" | "lease" | "releaseLease" | "setEnabled" | "setWakeOnNotes" | "switches" | "assertTypable"
  | "assertManageable" | "assertMayEnd" | "holdToEnd" | "renewLease"
>;

/**
 * A terminal with nobody at a screen, for session_create and session_send_keys: the relay a
 * person's pane goes through. `nameOf` names the token's person in the terminal audit.
 */
export interface FleetTerminalTools {
  client: Pick<HeadlessTerminal, "createSession" | "pressKeys">;
  /** The controller the REST routes rename, end and read a session with. */
  mux: Pick<TerminalMuxController, "rename" | "terminate" | "history">;
  /** Asks the host for a report and waits for it, for a session made a moment ago. */
  report: (hostId: string) => Promise<boolean>;
  nameOf: (userId: string) => Promise<string | null>;
}

/**
 * What the admin tools change: this fleet's HTTP connections, and two things that belong to
 * the whole server — the application's switches and where notifications go. Each is the
 * service its REST route calls.
 */
export interface FleetAdminTools {
  connections: Pick<HttpConnectionsService, "list" | "create" | "update" | "remove" | "resolveById">;
  /** Whether a person is a server administrator now: the role the server-wide routes ask for. */
  isServerAdmin: (userId: string) => Promise<boolean>;
  /** Refuses whoever may not save the fleet settings form (`PUT /fleet/settings`), by that route's own guard. */
  assertMayManageFleet: McpAuthorityService["assertMayManageFleet"];
  fleetSettings: Pick<FleetSettingsService, "resolve" | "update">;
  /** Refuses whoever may not read what the fleet's administrators set up (`assertMayReadFleetSetup`). */
  assertMayReadFleetSetup: McpAuthorityService["assertMayReadFleetSetup"];
  programs: Pick<AiProgramsService, "list" | "create" | "update" | "remove">;
  /** `null` where the settings store is not configured. */
  flags: Pick<SettingsService, "flags" | "setMany"> | null;
  /** `null` where the notifier is not configured (and always on the desktop: `notify-admin.ts`). */
  notify: FleetNotifyTools | null;
}

/**
 * The notifier's service and its channels' settings. The channels come with the service
 * rather than from an import here, because importing them brings the mailer into every
 * build of this gateway, the desktop's included (`notify-admin.ts` says why).
 */
export interface FleetNotifyTools {
  service: Pick<
    NotifyService,
    "listTargets" | "createTarget" | "updateTarget" | "deleteTarget" | "listRules" | "createRule" | "updateRule" | "deleteRule"
  >;
  channels: readonly NotifyChannelBrief[];
}

/** The bytes each key sends: what a terminal sends for it in its default modes. */
const KEY_BYTES: Record<SessionKey, string> = {
  enter: "\r",
  escape: "\x1b",
  tab: "\t",
  space: " ",
  backspace: "\x7f",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  y: "y",
  n: "n",
  "0": "0",
  "1": "1",
  "2": "2",
  "3": "3",
  "4": "4",
  "5": "5",
  "6": "6",
  "7": "7",
  "8": "8",
  "9": "9",
};
/** The second half of the tool's limit (`SESSION_KEYS_MAX`), held where the bytes leave. */
const KEYS_PER_CALL = 16;

function nodeRunOf({ outputs, subject, subjectUrl, ...rest }: WorkflowNodeRunInput): NodeRunInput {
  return { ...rest, given: traceGivenOf(outputs), ...subjectGiven(subject, subjectUrl) };
}

import type { McpUserIdentity } from "./user-mcp-keys.service";
import { ApiHostSetupTools, type FleetHostSetupDeps } from "./host-setup-tools";
import { ApiRepoFileTools, type FleetRepoFileDeps } from "./repo-file-tools";
import { publicToolError, withPublicToolErrors } from "./tool-errors";

/** Who asked, as the panes of the machine show it. A coding CLI's change reads as "MCP". */
export interface VmToolActor {
  id: string;
  name: string;
  /** Whether they may give a machine the credentials its tags carry; absent: they may not. */
  granter?: CredentialGranter;
}

/**
 * The machine tools, when this server runs the VM module — never in the desktop app, which
 * holds no provider credentials. Every method takes the caller's scope and resolves the host
 * in it first, the same guarantee as the rest of this gateway.
 */
export interface FleetVmTools {
  link(scope: string, hostId: string, input: VmLinkInput): Promise<{ name: string; location: string; externalId: string }>;
  unlinkPlan(scope: string, hostId: string): Promise<DestroyPlan>;
  unlink(scope: string, hostId: string): Promise<{ hostId: string; name: string }>;
  enrollPlan(scope: string, hostId: string, actor: VmToolActor): Promise<DestroyPlan>;
  enroll(scope: string, hostId: string, actor: VmToolActor): Promise<{ name: string }>;
  status(scope: string, hostId: string | null): Promise<unknown>;
  powerPlan(scope: string, hostId: string, action: VmPowerAction): Promise<DestroyPlan | null>;
  power(scope: string, hostId: string, action: VmPowerAction, actor: VmToolActor): Promise<{ name: string }>;
  /** What `create` would refuse for the credentials of the machine's tags; `granter.shown` hears which it gets. */
  createPlan(scope: string, input: VmCreateRequest & { idempotencyKey: string }, granter: CredentialGranter): Promise<void>;
  create(scope: string, input: VmCreateRequest & { idempotencyKey: string }, actor: VmToolActor): Promise<{ hostId: string; label: string }>;
  deletePlan(scope: string, hostId: string): Promise<DestroyPlan>;
  remove(scope: string, hostId: string, confirmName: string, actor: VmToolActor): Promise<{ name: string }>;
  /** What a provider offers; the provider is looked up in the scope. */
  catalog(scope: string, providerId: string): Promise<unknown>;
}

/** The person's own screens, language and notices: what the `/prefs`, `/account/locale` and `/notifications` routes call. */
export interface FleetAccountTools {
  prefs: Pick<PrefsService, "read" | "createLayout" | "renameLayout" | "saveScreenLayout" | "removeLayout" | "putHostPref" | "deleteHostPref">;
  locale: {
    read: (userId: string) => Promise<string | null>;
    write: (userId: string, locale: string | null) => Promise<void>;
  };
  feed: Pick<PersonalFeed, "page">;
}

/** What the tools behind `hosts:ai-cli` and `hosts:ai-sign-in` use: the services the REST routes call. */
export interface FleetAiHostTools {
  signIns: Pick<DeviceSignIns, "plan" | "start" | "get" | "cancel">;
  readiness: Pick<AiCliReadiness, "lastSaid">;
  installs: Pick<AiCliInstallsService, "list" | "preview" | "set" | "remove" | "apply">;
}

/** Work claims for the claim tools: the service the REST routes call. */
export type FleetClaimTools = Pick<ClaimsService, "list" | "check" | "set" | "releaseOwn" | "seen">;

/** Session notes for the note tools: the service the REST routes call, and the person's name. */
export interface FleetNoteTools {
  service: Pick<SessionNotesService, "read" | "send" | "ack" 
  | "counts" | "history" | "exchanges" | "setAccepting">;
  nameOf: (userId: string) => Promise<string | null>;
}

/**
 * Workflows for the workflow_* tools, when this server runs the workflow module: the same
 * service the dashboard's routes call, and the two lists an author needs beside it.
 */
export interface FleetWorkflowTools {
  service: Pick<
    WorkflowsService,
    | "list" | "get" | "create" | "update" | "setEnabled" | "remove" | "versions" | "definition"
    | "runManual" | "continueRun" | "continuePreview" | "listRuns" | "listRunsPage" | "getRun" | "cancelRun" | "editRun" | "pauseRun" | "resumeRun" | "retryStep" | "skipStep" | "pendingApprovals" | "trace"
    | "decide" | "issues" | "issueMoves" | "forgetIssue" | "startNow" | "acknowledgeLease" | "overridePreview" | "lockGroups" | "stepOfRun" | "stopCleanup" | "runNode" | "nodeRunPreview"
  >;
  /** What a running command has printed, as the run page reads it; absent where nothing relays it. */
  liveOutput?: { live: Pick<LiveOutputs, "read">; registry: Pick<AgentRegistryService, "isConnected" | "commandAbility"> };
  /** Holding new runs back on the whole server (`workflow-drain.ts`); absent where nothing drains it. */
  drain?: Pick<WorkflowDrain, "view" | "turn">;
  /** `workflowsEnabled`: starting anything needs it, as on the routes; reading and changing do not. */
  enabled: () => Promise<boolean>;
  programs: Pick<AiProgramsService, "catalog" | "list">;
  /** What pdmux installs, to read. Changing it takes `hosts:ai-cli` (`FleetAiHostTools`). Absent in the desktop app. */
  installs?: Pick<AiCliInstallsService, "list"> | null;
  connections: Pick<HttpConnectionsService, "list">;
  /** The AIs of a scope; absent where nothing manages them. */
  ais?: Pick<WorkflowAisService, "list" | "uses" | "create" | "update" | "remove" | "rested">;
  /** The reader of a step's conversation that the route uses, with its floor between two questions, and its door to the host. */
  conversations?: StepConversationTools;
  /** A person's name as the dashboard shows it (name, else email); null when there is no such person. */
  nameOf: (userId: string) => Promise<string | null>;
}

/** How deep and wide a layout or a card setting may be before it is too much to check. */
const LAYOUT_WALK = { depth: 32, count: 100_000 };

/** A layout as a token may see it, marked `partial` when something was left out. */
function scopedLayout(layout: LayoutView, reachable: ReadonlySet<string>): LayoutView & { partial?: true } {
  const { payload, partial } = layoutInScope(layout.payload, reachable);
  return { ...layout, payload, ...(partial ? { partial: true as const } : {}) };
}

/** A refused stale save carries the newer layout whole: the token is told the revision only. */
function withoutStoredLayout(error: unknown): never {
  if (!(error instanceof AppException) || error.code !== "LAYOUT_REVISION_CHANGED") throw error;
  const revision = (error.details as { revision?: number } | undefined)?.revision;
  throw new AppException(error.code, error.message, 409, { revision });
}

const RUN_STATUSES: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention", "succeeded", "failed", "cancelled", "handed-over"];

const peopleLogger = new ProductLogger("McpPeopleTools");

/**
 * What is not a refusal of the product's own answers as a plain 500, as over REST. For the tools about people, whose
 * service goes through Better Auth's adapter: its database errors are not ones `publicToolError` knows.
 */
function plainFailure(tool: string): (error: unknown) => never {
  return (error) => {
    const said = publicToolError(error);
    if (said instanceof AppException) throw said;
    peopleLogger.error(`${tool} failed: ${error instanceof Error ? error.message : String(error)}`);
    throw new AppException("INTERNAL_ERROR", "Internal server error", 500);
  };
}

/**
 * A whole fleet's view of pdmux, assembled from the same services the dashboard's
 * controllers call.
 *
 * ⚠ THIS FILE IS WHERE THE GUARANTEE MOVED TO. In host mode there was no parameter
 * through which a caller could name another machine; here `hostId` arrives from the
 * caller, and what stops it reaching somebody else's scope is that EVERY method
 * passes `this.scope` into `HostsService.get(scope, id)` (or a sibling that takes
 * the scope) before doing anything. `fleet-gateway.spec.ts` exists to assert that,
 * because `packages/mcp` has no database and cannot.
 *
 * ⚠ A HOST IN ANOTHER SCOPE IS 404, NOT 403. `HostsService.get` already answers that
 * way and it must not be "improved": 403 confirms the id exists, which is a fact the
 * caller was not entitled to.
 *
 * ⚠ A HOST CREDENTIAL IS HANDED OUT ONLY WITH `hosts:credentials`. Every call that could passes `granter`
 * (`fleet/credential-grant.ts`), which asks for that permission of this one key; so a tag that carries one, and a code
 * for a host that receives one, are refused to any other, whoever it belongs to. Values have no way in or out here.
 *
 * ⚠ NOTHING HERE MINTS A CREDENTIAL, and no tool reaches the routes that do. The
 * enrollment code is the apparent exception and is not one — it is single-use, dies
 * in fifteen minutes, is scoped to one host the caller already controls, and
 * redeems into a credential for A MACHINE. An MCP token redeems into this entire
 * surface. Different objects.
 */
export class ApiFleetGateway implements PdmuxFleetGateway {
  constructor(
    private readonly identity: McpUserIdentity,
    private readonly deps: {
      hosts: HostsService;
      hostServices: HostServicesService;
      metrics: MetricsService;
      git: GitService;
      enrollments: AgentEnrollmentsService;
      exec: AgentExecService;
      updates: AgentUpdateService;
      origin: string;
      /** The address the API resolved for the MCP request; null or absent when unknown. */
      clientAddress?: string | null;
      scopeLabel: string;
      /** Mutating calls only — see `recordToolAudit` at the call site. */
      audit: (entry: { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> }) => void;
      /** `null` on a server without the VM module; the vm_* tools then answer VM_PROVIDERS_UNAVAILABLE. */
      vm?: FleetVmTools | null;
      /** `null` until the composition root provides it; the file tools then answer HOST_FILES_UNAVAILABLE. */
      files?: FleetRepoFileDeps | null;
      /** `null` until the composition root provides it; the host settings tools then answer HOST_SETUP_UNAVAILABLE. */
      setup?: FleetHostSetupDeps | null;
      /** Automated input into sessions; `null` until the composition root provides it. */
      sessions?: FleetSessionTools | null;
      /** The AI programs an organization has, for what a start asks before it acts. Null: not known, and then a start is an administrator's. */
      programs?: Pick<AiProgramsService, "catalog"> | null;
      /** `null` on a server without the workflow module; the workflow tools then answer WORKFLOWS_UNAVAILABLE. */
      workflows?: FleetWorkflowTools | null;
      /** `null` until the composition root provides it; the admin tools then answer ADMIN_TOOLS_UNAVAILABLE. */
      admin?: FleetAdminTools | null;
      /** `null` on the desktop; the server administration tools then answer ADMIN_TOOLS_UNAVAILABLE. */
      serverAdmin?: FleetServerAdminTools | null;
      /** `null` until the composition root provides it; the icon tools then answer ADMIN_TOOLS_UNAVAILABLE. */
      identityIcons?: Pick<IdentityIconsService, "list" | "put" | "remove"> | null;
      /** `null` until the composition root provides it; session_create and session_send_keys then answer TERMINAL_UNAVAILABLE. */
      terminal?: FleetTerminalTools | null;
      /** `null` until the composition root provides it; the claim tools then answer CLAIMS_UNAVAILABLE. */
      claims?: FleetClaimTools | null;
      /** `null` in the desktop app, which installs no AI program on a host. */
      aiHosts?: FleetAiHostTools | null;
      /** The extra permissions of this credential (`KeyPermissionsService.require`); absent, it has none. */
      allowed?: WorkflowActor["allowed"];
      /** `null` until the composition root provides it; the conversation tools then answer CONVERSATION_UNSUPPORTED. */
      conversations?: FleetConversationTools | null;
      pictures?: FleetPictureTools | null;
      /** The rate limit of a REST route, counted for a tool that does what the route does. */
      budget?: ToolBudget | undefined;
      shares?: SharesService | null;
      /** What a key may do about people, for user_approve; null in the desktop app. */
      people?: PeopleService | null;
      /** `null` in the desktop app, which has no organizations; the team tools then answer TEAMS_DISABLED. */
      teams?: KeyTeamsService | null;
      /** `null` in the desktop app; the secret_request tools then answer SECRET_REQUESTS_UNAVAILABLE. */
      secretRequests?: SecretRequestsService | null;
      invitations?: KeyInvitationsService | null;
      /** `null` in the desktop app, which keeps no credentials. */
      credentials?: FleetCredentialTools | null;
      hostKeys?: FleetHostKeyDeps | null;
      cloudflareConnection?: FleetCloudflareTools | null;
      vmProviders?: FleetVmProviderTools | null;
      /** Whether this credential has an extra permission now, asked without leaving a trace of a refusal. */
      holds?: (permission: KeyPermission) => Promise<boolean>;
      /** `null` until the composition root provides it; the note tools then answer NOTES_UNAVAILABLE. */
      notes?: FleetNoteTools | null;
      /** `null` until the composition root provides it; the screen and notice tools then answer ACCOUNT_TOOLS_UNAVAILABLE. */
      account?: FleetAccountTools | null;
    },
  ) {}

  private get scope(): string {
    return this.identity.organizationId;
  }

  private get tier(): PdmuxTier {
    // ⚠ THE EFFECTIVE TIER, never the stored one. What the person was granted is
    // history; what their authority allows right now is the answer.
    return this.identity.effectiveTier;
  }

  /** ⚠ Wrapped here: the boundary's `withPublicToolErrors` reaches the gateway's own methods only. */
  get hostSetup(): PdmuxHostSetupGateway {
    return withPublicToolErrors(new ApiHostSetupTools(
      { scope: this.scope, userId: this.identity.userId, tier: this.tier, granter: () => this.granter() },
      {
        hosts: this.deps.hosts,
        hostServices: this.deps.hostServices,
        enrollments: this.deps.enrollments,
        setup: this.deps.setup ?? null,
        vm: this.deps.vm ?? null,
        audit: this.deps.audit,
      },
    ));
  }

  /**
   * The scope gate, named so every call site reads as one.
   *
   * Calling it for its side effect rather than its value is deliberate: a method
   * that does not otherwise need the host row still must not act before the scope
   * has been checked.
   */
  private async assertReachable(hostId: string): Promise<void> {
    await this.deps.hosts.get(this.scope, hostId);
  }

  /**
   * ⚠ A SHORT ROW PER HOST, NOT THE FULL VIEW. `HostView` carries services,
   * heartbeat, usage and the last update per host; returning it for forty machines
   * would spend most of a model's context on data it did not ask for. `host_detail`
   * is there for the full picture of one.
   */
  async listHosts(filter: { onlineOnly?: boolean; tag?: string; query?: string }): Promise<HostBrief[]> {
    const rows = await this.deps.hosts.list(this.scope);
    const query = filter.query?.trim().toLowerCase();
    return rows
      .filter((row) => (filter.onlineOnly ? row.online : true))
      .filter((row) => (filter.tag ? (row.tags ?? []).includes(filter.tag) : true))
      .filter((row) => (query ? row.label.toLowerCase().includes(query) : true))
      .map((row) => ({
        id: row.id,
        label: row.label,
        online: row.online,
        enabled: row.enabled,
        agentVersion: row.agentVersion ?? null,
        agentVersionState: row.agentVersionState ?? null,
        os: row.os ?? null,
        arch: row.arch ?? null,
        tags: row.tags ?? [],
        lastUpdateCode: row.lastUpdate?.code ?? null,
      }));
  }

  async detail(hostId: string): Promise<HostSummary> {
    const host = await this.deps.hosts.get(this.scope, hostId);
    const row = (await this.deps.hosts.list(this.scope)).find((candidate) => candidate.id === host.id);
    return {
      id: host.id,
      label: host.label,
      address: host.address ?? null,
      agentAddress: host.agentAddress ?? null,
      description: host.description ?? null,
      tags: host.tags ?? [],
      enabled: host.enabled,
      online: row?.online ?? false,
      agentVersion: host.agentVersion ?? null,
      os: host.os ?? null,
      arch: host.arch ?? null,
      capabilities: host.capabilities ?? [],
      lastSeenAt: host.lastSeenAt ? new Date(host.lastSeenAt).toISOString() : null,
      hooks: hooksForTier(hostHooksReport(row), this.tier),
    };
  }

  async metrics(hostId: string, windowSec: number, includeSeries: boolean): Promise<HostMetricsReport> {
    // `series` is scope-free, so the scope check has to happen here — the same
    // shape the metrics controller uses.
    await this.assertReachable(hostId);
    return metricsReport(await this.deps.metrics.series(hostId, { windowSec, stepSec: 30 }), includeSeries);
  }

  async sessions(hostId: string): Promise<HostSessionsReport> {
    await this.assertReachable(hostId);
    const row = (await this.deps.hosts.list(this.scope)).find((candidate) => candidate.id === hostId);
    return sessionsReport(row);
  }

  async services(hostId: string): Promise<unknown> {
    return this.deps.hostServices.list(this.scope, hostId);
  }

  async usage(hostId: string): Promise<HostUsageReport> {
    await this.assertReachable(hostId);
    const row = (await this.deps.hosts.list(this.scope)).find((candidate) => candidate.id === hostId);
    return usageReport(row, Date.now());
  }

  async repos(hostId: string): Promise<unknown> {
    return this.deps.git.listRepos(this.scope, hostId);
  }

  /** Whether this key may hand out credentials: only by the permission, never by what its person may do. */
  private granter(): CredentialGranter {
    const { allowed } = this.deps;
    return granterOf(keySession(this.identity, null), allowed ? { require: (_key, permission, refusal) => allowed(permission, refusal) } : undefined);
  }

  async createHostPlan(input: CreateHostInput): Promise<DestroyPlan | null> {
    const { granter, effects, shown } = listening(this.granter());
    await this.deps.hosts.judgeWrite(this.scope, null, input, granter);
    if (effects.length === 0) return null;
    this.deps.audit({ tool: "host_create", target: { type: "host", label: input.label }, metadata: { tags: input.tags, ...effectsAudit(effects, granter.used), dryRun: true, confirmed: false } });
    return {
      willDestroy: [
        { type: "enrollment-code", label: input.label, note: "whoever runs the install command becomes this host and gets what is listed here" },
        ...credentialItems(effects, { host: input.label }),
      ],
      reversible: false,
      retryWith: { ...input, confirm: true, shown: shown({ tool: "host_create", args: input }) },
    };
  }

  async createHost(input: CreateHostInput, shown?: string): Promise<FleetEnrollmentOffer> {
    const granter = expecting(this.granter(), { tool: "host_create", args: input }, shown);
    // One call registers the host AND mints its code — `createWithEnrollment` exists
    // because a row in a table is not a host until a command runs on the machine.
    const created = await this.deps.hosts.createWithEnrollment(
      this.scope,
      { label: input.label ?? "", address: input.address, description: input.description, tags: input.tags },
      this.identity.userId,
      { granter },
    );
    this.deps.audit({ tool: "host_create", target: { type: "host", id: created.id, label: created.label }, ...(granter.used ? { metadata: { tags: created.tags, confirmed: true, ...permissionAudit(granter.used) } } : {}) });
    if (!created.enrollment) {
      // ⚠ NOT A FAILED CREATE. `createWithEnrollment` deliberately swallows a mint
      // failure because "the host is the durable thing"; the caller asks for a code
      // separately rather than treating the host as absent.
      throw Object.assign(
        new Error(
          `Host "${created.label}" was registered but no enrollment code could be minted. Call host_install_command with hostId ${created.id}.`,
        ),
        { code: "ENROLLMENT_UNAVAILABLE" },
      );
    }
    return this.offer(created.id, created.label, created.enrollment);
  }

  async updateHostPlan(hostId: string, patch: CreateHostInput & { enabled?: boolean }): Promise<DestroyPlan | null> {
    if (patch.tags === undefined) return null;
    const { granter, effects, shown } = listening(this.granter());
    const host = await this.deps.hosts.get(this.scope, hostId);
    await this.deps.hosts.judgeWrite(this.scope, host.id, patch, granter);
    if (effects.length === 0) return null;
    // Taking a tag off needs no permission unless it hands another credential out, and must not tell a key without it which credentials there are.
    const named = Boolean(granter.used) || Boolean(await this.deps.holds?.("hosts:credentials"));
    this.deps.audit({ tool: "host_update", target: { type: "host", id: host.id, label: host.label }, metadata: { tags: { before: host.tags, after: patch.tags }, ...effectsAudit(effects, granter.used, named), dryRun: true, confirmed: false } });
    return { willDestroy: credentialItems(effects, { named }), reversible: true, retryWith: { hostId, ...patch, confirm: true, shown: shown({ tool: "host_update", args: { hostId, ...patch } }) } };
  }

  async updateHost(hostId: string, patch: CreateHostInput & { enabled?: boolean }, shown?: string): Promise<HostSummary> {
    const granter = expecting(this.granter(), { tool: "host_update", args: { hostId, ...patch } }, shown);
    let tags: { before: string[]; after: string[] } | undefined;
    await this.deps.hosts.update(this.scope, hostId, patch, { granter, tagsChanged: (change) => { tags = change; } });
    this.deps.audit({ tool: "host_update", target: { type: "host", id: hostId }, metadata: { fields: Object.keys(patch), ...(tags ? { tags } : {}), ...(granter.used ? { confirmed: true, ...permissionAudit(granter.used) } : {}) } });
    return this.detail(hostId);
  }

  async enrollment(hostId: string, shown?: string): Promise<FleetEnrollmentOffer> {
    const host = await this.deps.hosts.get(this.scope, hostId);
    const granter = expecting(this.granter(), { tool: "host_install_command", args: { hostId } }, shown);
    const minted = await this.deps.enrollments.create(this.scope, hostId, this.identity.userId, null, granter);
    this.deps.audit({ tool: "host_install_command", target: { type: "host", id: hostId, label: host.label }, ...(granter.used ? { metadata: { confirmed: true, ...permissionAudit(granter.used) } } : {}) });
    return this.offer(host.id, host.label, minted);
  }

  async enrollmentPlan(hostId: string): Promise<DestroyPlan | null> {
    const live = await this.deps.enrollments.current(this.scope, hostId);
    const { granter, effects, shown } = listening(this.granter());
    await this.deps.hosts.get(this.scope, hostId, true);
    await this.deps.hosts.assertMayHandOut(this.scope, hostId, granter);
    if (live || effects.length > 0) {
      this.deps.audit({
        tool: "host_install_command",
        target: { type: "host", id: hostId },
        metadata: { ...effectsAudit(effects, granter.used), dryRun: true, confirmed: false },
      });
    }
    // Nothing live means nothing is voided, so minting needs no confirmation — which
    // is what keeps a fresh host frictionless.
    if (!live && effects.length === 0) return null;
    return {
      willDestroy: [
        ...(live ? [{
          type: "enrollment-code",
          count: 1,
          note: "a live code for this host — minting a new one retires it, so an install somebody is part-way through will fail",
        }] : []),
        ...(effects.length > 0 ? [{ type: "enrollment-code", note: "whoever runs the new install command becomes this host and gets what is listed here" }] : []),
        ...credentialItems(effects),
      ],
      reversible: false,
      retryWith: { hostId, confirm: true, ...(effects.length > 0 ? { shown: shown({ tool: "host_install_command", args: { hostId } }) } : {}) },
    };
  }

  async enrollmentStatus(hostId: string): Promise<EnrollmentStatusReport> {
    // The NEWEST code in any state, not `current()`: that one skips redeemed and
    // revoked codes, so the answer for "the installer did run" was `null`, which the
    // tool printed as "done".
    return enrollmentReport(await this.deps.enrollments.latest(this.scope, hostId));
  }

  async updateAgent(hostId: string, input: { version?: string; force: boolean }): Promise<unknown> {
    const accepted = await this.deps.updates.updateHost(this.scope, hostId, {
      version: input.version ?? null,
      force: input.force,
    });
    this.deps.audit({
      tool: "host_agent_update",
      target: { type: "host", id: hostId },
      metadata: { version: input.version ?? null, force: input.force },
    });
    return {
      ...accepted,
      // ⚠ SAID IN THE RESULT, not only in a skill. Every reader of this API expects
      // "it returned" to mean "it worked"; here it means the frame was accepted.
      note: "Accepted, not finished. The outcome arrives later on the host — poll host_agent_update_status and correlate on commandId.",
    };
  }

  async updateAgentPlan(hostId: string, input: { version?: string }): Promise<DestroyPlan> {
    const host = await this.deps.hosts.get(this.scope, hostId);
    return {
      willDestroy: [
        {
          type: "agent-version",
          label: host.label,
          note: `forces ${host.agentVersion ?? "the running agent"} to be replaced with ${input.version ?? "the newest build"} even if that is not newer — there is no downgrade tool to undo it`,
        },
      ],
      reversible: false,
      retryWith: { hostId, version: input.version, force: true, confirm: true },
    };
  }

  async agentUpdateStatus(hostId: string): Promise<unknown> {
    const host = await this.deps.hosts.get(this.scope, hostId);
    return host.lastUpdate ?? { phase: null, note: "No update has been attempted on this host." };
  }

  async updateFleet(hostIds: string[], version: string): Promise<unknown> {
    const result = await this.deps.updates.updateFleet(this.scope, { hostIds, version });
    this.deps.audit({
      tool: "fleet_agent_update",
      metadata: { dryRun: false, confirmed: true, hosts: hostIds.length, version },
    });
    return result;
  }

  async updateFleetPlan(hostIds: string[], version: string): Promise<DestroyPlan> {
    // Named, not counted: the scope check is what makes the count honest, and a host
    // in another scope must not appear in a list of what is about to change.
    const reachable: string[] = [];
    for (const hostId of hostIds) {
      const host = await this.deps.hosts.get(this.scope, hostId);
      reachable.push(host.label);
    }
    // ⚠ AFTER THE SCOPE CHECK, AND THE COUNT IS THE REACHABLE ONE. Auditing first
    // recorded what was ASKED FOR — so a call naming a host in somebody else's scope
    // wrote that id into this caller's own trail, which is a fact they were refused
    // the right to learn. `deleteHostPlan` already resolved the host before auditing;
    // this is the same order.
    this.deps.audit({
      tool: "fleet_agent_update",
      metadata: { dryRun: true, confirmed: false, hosts: reachable.length, version },
    });
    return {
      willDestroy: [
        {
          type: "agent-version",
          count: reachable.length,
          note: `each of ${reachable.join(", ")} replaces its binary and exits. Refused with NO_CANARY unless some host already runs ${version}.`,
        },
      ],
      reversible: false,
      retryWith: { hostIds, version, confirm: true },
    };
  }

  async deleteHostPlan(hostId: string): Promise<DestroyPlan> {
    const host = await this.deps.hosts.get(this.scope, hostId);
    // ⚠ THE DRY RUN IS RECORDED TOO. "Somebody's agent tried to delete a host" is the
    // entry an operator most wants and the one it is most tempting to skip — a plan
    // that leaves no trace makes an abandoned attempt indistinguishable from one that
    // never happened.
    this.deps.audit({
      tool: "host_delete",
      target: { type: "host", id: hostId, label: host.label },
      metadata: { dryRun: true, confirmed: false },
    });
    const row = (await this.deps.hosts.list(this.scope)).find((candidate) => candidate.id === hostId);
    return {
      willDestroy: [
        { type: "host", id: host.id, label: host.label },
        {
          type: "agent-token",
          note: "cascade — the agent on that machine is refused for ever and must be re-enrolled before it reports again",
        },
        { type: "mcp-key", note: "cascade — any coding-CLI key bound to this host stops working" },
        { type: "metric-history", note: "every sample recorded for this host" },
        ...(row?.online
          ? [{ type: "live-connection", note: "an agent is connected RIGHT NOW; it is disconnected once the row is gone" }]
          : []),
      ],
      reversible: false,
      retryWith: { hostId, confirm: true },
    };
  }

  async deleteHost(hostId: string): Promise<{ id: string; label: string }> {
    // The names of credentials that may still be on the machine are in the audit log, not for a tool.
    const { credentialsLeft: _left, ...removed } = await this.deps.hosts.remove(this.scope, hostId);
    this.deps.audit({
      tool: "host_delete",
      target: { type: "host", id: removed.id, label: removed.label },
      // `confirmed` is what separates "a person agreed" from "a token did it". This
      // method is only reachable through the confirmed branch.
      metadata: { dryRun: false, confirmed: true },
    });
    return removed;
  }

  private get vm(): FleetVmTools {
    const tools = this.deps.vm;
    if (!tools) throw Object.assign(new Error("This pdmux server has no VM providers"), { code: "VM_PROVIDERS_UNAVAILABLE" });
    return tools;
  }

  private get vmActor(): VmToolActor {
    return { id: this.identity.userId, name: "MCP" };
  }

  /** The second half of the tier rule, like `run`'s: it survives a tool registered by mistake. */
  private assertTier(needs: PdmuxTier, what: string): void {
    const rank: PdmuxTier[] = ["read", "operate", "admin"];
    if (rank.indexOf(this.tier) < rank.indexOf(needs)) {
      throw Object.assign(new Error(`This token cannot ${what}`), { code: "MCP_TIER_INSUFFICIENT" });
    }
  }

  /** Wrapped like `hostSetup`. */
  get hostKeys(): PdmuxHostKeyGateway {
    return withPublicToolErrors(new ApiHostKeyTools({
      scope: this.scope,
      hosts: this.deps.hosts,
      keys: this.deps.hostKeys ?? null,
      mayRead: () => this.admin.assertMayReadFleetSetup(this.identity.userId, this.scope),
      administer: (tool) => this.assertFleetAdmin(tool, "revoke a host's token or key"),
      audit: this.deps.audit,
    }));
  }

  /** Wrapped like `hostSetup`. */
  get connections(): PdmuxConnectionGateway {
    return withPublicToolErrors(new ApiConnectionTools({
      scope: this.scope,
      providers: this.deps.vmProviders ?? null,
      cloudflareConnection: this.deps.cloudflareConnection ?? null,
      administer: (tool) => this.assertFleetAdmin(tool, "change a connection"),
      audit: this.deps.audit,
    }));
  }

  /** Wrapped like `hostSetup`, for the same reason. */
  get repoFiles(): PdmuxRepoFileGateway {
    return withPublicToolErrors(new ApiRepoFileTools(
      { scope: this.scope, tier: this.tier },
      { hosts: this.deps.hosts, git: this.deps.git, host: this.deps.files ?? null, audit: this.deps.audit },
    ));
  }

  async vmStatus(hostId?: string): Promise<unknown> {
    return this.vm.status(this.scope, hostId ?? null);
  }

  async vmPowerPlan(hostId: string, action: VmPowerAction): Promise<DestroyPlan | null> {
    const plan = await this.vm.powerPlan(this.scope, hostId, action);
    if (plan) this.deps.audit({ tool: "vm_power", target: { type: "host", id: hostId }, metadata: { action, dryRun: true, confirmed: false } });
    return plan;
  }

  async vmPower(hostId: string, action: VmPowerAction): Promise<unknown> {
    this.assertTier(action === "stop" || action === "reset" ? "admin" : "operate", `${action} a machine`);
    const view = await this.vm.power(this.scope, hostId, action, this.vmActor);
    this.deps.audit({ tool: "vm_power", target: { type: "host", id: hostId, label: view.name }, metadata: { action } });
    return view;
  }

  async vmCreatePlan(input: VmCreateRequest): Promise<DestroyPlan | null> {
    this.assertTier("admin", "create a machine");
    const { granter, effects, shown } = listening(this.granter());
    // Fixed here, so that the confirmed call is the one that was shown.
    const asked = { ...input, idempotencyKey: input.idempotencyKey ?? crypto.randomUUID() };
    await this.vm.createPlan(this.scope, asked, granter);
    if (effects.length === 0) return null;
    this.deps.audit({ tool: "vm_create", target: { type: "host", label: input.label }, metadata: { tags: input.tags, ...effectsAudit(effects, granter.used), dryRun: true, confirmed: false } });
    return { willDestroy: credentialItems(effects, { host: input.label }), reversible: false, retryWith: { ...asked, confirm: true, shown: shown({ tool: "vm_create", args: asked }) } };
  }

  async vmCreate(input: VmCreateRequest, shown?: string): Promise<unknown> {
    this.assertTier("admin", "create a machine");
    const asked = { ...input, idempotencyKey: input.idempotencyKey ?? crypto.randomUUID() };
    const granter = expecting(this.granter(), { tool: "vm_create", args: asked }, shown);
    const created = await this.vm.create(this.scope, asked, { ...this.vmActor, granter });
    this.deps.audit({ tool: "vm_create", target: { type: "host", id: created.hostId, label: created.label }, ...(granter.used ? { metadata: { tags: input.tags, confirmed: true, ...permissionAudit(granter.used) } } : {}) });
    return created;
  }

  async vmDeletePlan(hostId: string): Promise<DestroyPlan> {
    const plan = await this.vm.deletePlan(this.scope, hostId);
    this.deps.audit({ tool: "vm_delete", target: { type: "host", id: hostId }, metadata: { dryRun: true, confirmed: false } });
    return plan;
  }

  async vmDelete(hostId: string, confirmName: string): Promise<unknown> {
    this.assertTier("admin", "delete a machine");
    const view = await this.vm.remove(this.scope, hostId, confirmName, this.vmActor);
    this.deps.audit({ tool: "vm_delete", target: { type: "host", id: hostId, label: view.name }, metadata: { dryRun: false, confirmed: true } });
    return view;
  }

  async run(
    hostId: string,
    input: { command: string; args: string[]; cwd?: string; timeoutMs?: number },
  ): Promise<ExecOutcome> {
    // The tier refusal happens in the tool, before this is reached; this is the
    // second half of the same rule and the one that survives a refactor.
    if (this.tier === "read") {
      throw Object.assign(new Error("This token cannot run commands"), { code: "MCP_TIER_INSUFFICIENT" });
    }
    const result = await this.deps.exec.run(this.scope, hostId, input);
    // ⚠ THE ARGUMENTS ARE NOT LOGGED. A command line is the one thing on this surface
    // most likely to carry a secret somebody passed on it, and an audit trail that
    // records secrets is a second place they leak from.
    this.deps.audit({
      tool: "run_command",
      target: { type: "host", id: hostId },
      metadata: { command: input.command, argCount: input.args.length },
    });
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
      timedOut: result.timedOut,
      code: result.code,
      message: result.message,
    };
  }

  async findFreeSessions(filter: { want: "idle" | "shell"; hostId?: string; profile?: string }): Promise<FreeSession[]> {
    if (filter.hostId) await this.assertReachable(filter.hostId);
    const rows = await this.deps.hosts.list(this.scope);
    const free = rows
      .filter((row) => row.online && row.enabled && (!filter.hostId || row.id === filter.hostId))
      .flatMap((row) => freeSessions(row, { want: filter.want, profile: filter.profile ?? null }).map((session) => ({ row, session })));
    return free.sort(chosenFirst).map(({ row, session }) => ({
      hostId: row.id,
      hostLabel: row.label,
      backend: session.backend ?? "tmux",
      ...(session.sessionId ? { sessionId: session.sessionId } : {}),
      ...(session.tmuxId ? { tmuxId: session.tmuxId } : {}),
      name: session.name,
      activity: activityBrief(session.activity),
      automation: sessionSwitches(session.automation),
    }));
  }

  async sessionSend(ref: SessionRef, input: { text: string; submit: boolean; leaseId?: string }): Promise<DispatchOutcome> {
    this.assertTier("operate", "type into a session");
    return this.dispatch("session_send", ref, "send", { text: input.text, submit: input.submit }, input.leaseId);
  }

  async sessionStart(
    ref: SessionRef,
    input: { program: string; model?: string; effort?: string; permissionMode: AgentPermissionMode; cwd?: string; leaseId?: string },
  ): Promise<DispatchOutcome> {
    // A CLI that asks before nothing runs what any prompt says, injected ones included.
    // ⚠ NOT THE WORKFLOW MODULE'S LIST: that module is not there on every server, and no list reads as no flag.
    const programs = await this.deps.programs?.catalog(this.scope);
    this.assertTier(!programs || startAsksNothing(input, programs) ? "admin" : "operate", "start an AI CLI in that mode");
    const { leaseId, ...request } = input;
    return this.dispatch("session_start_agent", ref, "start", request, leaseId);
  }

  async sessionScreen(ref: SessionRef, input: { leaseId?: string }): Promise<DispatchOutcome> {
    this.assertTier("operate", "read a session's screen");
    return this.dispatch("session_screen", ref, "screen", {}, input.leaseId);
  }

  async sessionLease(ref: SessionRef, ttlSec: number): Promise<SessionLeaseInfo> {
    this.assertTier("operate", "hold a session");
    const lease = await this.dispatcher.lease(this.scope, ref.hostId, sessionTarget(ref), this.sessionCaller, ttlSec * 1000);
    this.deps.audit({ tool: "session_lease", target: { type: "host", id: ref.hostId }, metadata: { leaseId: lease.leaseId, backend: ref.backend } });
    return { leaseId: lease.leaseId, expiresAt: lease.expiresAt, intervenedAt: lease.intervenedAt, intervenedBy: lease.intervenedBy };
  }

  async sessionRelease(leaseId: string): Promise<{ released: boolean }> {
    this.assertTier("operate", "release a session");
    const released = await this.dispatcher.releaseLease(this.scope, leaseId);
    this.deps.audit({ tool: "session_release", target: { type: "lease", id: leaseId } });
    return released;
  }

  async dispatchStatus(dispatchId: string): Promise<DispatchOutcome> {
    const outcome = outcomeOf(await this.dispatcher.get(this.scope, dispatchId));
    // A read credential gets the state and the code: not the screen's rows, not the host's sentence.
    if (this.tier !== "read") return outcome;
    const { lines: _lines, message: _message, activity: _activity, ...status } = outcome;
    return { ...status, message: null, activity: null };
  }

  /** The pane menu's two switches. Automated input off also ends a lease on the session, as there. */
  async sessionAutomationSet(ref: SessionRef, change: { enabled?: boolean; wakeOnNotes?: boolean }): Promise<SessionSwitches> {
    this.assertTier("operate", "switch automated input or the wake on a note");
    assertSwitchChange(change);
    const target = sessionTarget(ref);
    const { enabled, wakeOnNotes } = change;
    // One entry for each, as the menu leaves them: the first change stands when the second is refused.
    const audit = (changed: Record<string, boolean>): void =>
      this.deps.audit({ tool: "session_automation_set", target: { type: "host", id: ref.hostId }, metadata: { backend: target.backend, sessionKey: target.sessionKey, ...changed, ...KEPT_AS_CHOICE } });
    if (enabled !== undefined) {
      await this.dispatcher.setEnabled(this.scope, ref.hostId, target, enabled, this.switchCaller);
      audit({ enabled });
    }
    if (wakeOnNotes !== undefined) {
      await this.dispatcher.setWakeOnNotes(this.scope, ref.hostId, target, wakeOnNotes, this.switchCaller);
      audit({ wakeOnNotes });
    }
    return this.dispatcher.switches(this.scope, ref.hostId, target);
  }

  /** As `GET /fleet/settings` answers any member: what the sessions nobody decided for follow. */
  async automationDefaults(): Promise<AutomationDefaults> {
    return automationDefaultsOf(await this.admin.fleetSettings.resolve(this.scope));
  }

  /**
   * The two switches of the fleet settings form, and nothing else of it. ⚠ THE FORM'S OWN GUARD AS WELL AS THE TIER, and
   * audited as the form is: one call changes what every session of the organization takes.
   */
  async automationDefaultsSet(change: Partial<AutomationDefaults>): Promise<AutomationDefaults> {
    this.assertTier("admin", "change what sessions take by default");
    await this.admin.assertMayManageFleet({ userId: this.identity.userId, scopeId: this.scope, keyId: this.identity.keyId, tier: this.tier });
    const { automatedInput, wakeOnNotes } = change;
    if (automatedInput === undefined && wakeOnNotes === undefined) {
      throw new AppException("VALIDATION_FAILED", "Give automatedInput, wakeOnNotes or both", 400);
    }
    const settings = await this.admin.fleetSettings.update(this.scope, {
      ...(automatedInput === undefined ? {} : { automatedInputDefault: automatedInput }),
      ...(wakeOnNotes === undefined ? {} : { wakeOnNotesDefault: wakeOnNotes }),
    });
    this.deps.audit({ tool: "automation_defaults_set", target: { type: "fleet-settings" }, metadata: { settings } });
    return automationDefaultsOf(settings);
  }

  /** As opening a new terminal in the dashboard does: the same authorisation, the same audit. */
  async sessionCreate(hostId: string, name: string): Promise<SessionCreated> {
    this.assertTier("operate", "create a session");
    const created = await this.terminal.client.createSession(await this.terminalCaller(), hostId, name);
    this.deps.audit({ tool: "session_create", target: { type: "host", id: hostId }, metadata: { backend: "native", sessionKey: created.sessionId, name: created.name } });
    return { hostId, backend: "native", sessionId: created.sessionId, name: created.name };
  }

  /**
   * Keys, through a terminal, as a person presses them.
   *
   * ⚠ ONLY WHERE AUTOMATED INPUT IS ON, and on every condition session_screen
   * has (`assertTypable`) except a lease: these keys are a viewer's input, so a lease sees a
   * person step in, which is what the description tells the model before it calls.
   *
   * ⚠ THE KEY COUNT IS AUDITED, NOT THE KEYS. Sixteen digits are enough to carry a code.
   */
  async sessionSendKeys(hostId: string, given: string, keys: SessionKey[]): Promise<SessionKeysSent> {
    const sessionId = sessionIdOf(given);
    this.assertTier("operate", "press keys in a session");
    if (keys.length === 0 || keys.length > KEYS_PER_CALL) {
      throw new AppException("VALIDATION_FAILED", `Press 1-${KEYS_PER_CALL} keys per call`, 400);
    }
    const bytes = keys.map((key) => (Object.hasOwn(KEY_BYTES, key) ? KEY_BYTES[key] : null));
    if (bytes.some((value) => value === null)) {
      throw new AppException("VALIDATION_FAILED", `Only these keys exist here: ${Object.keys(KEY_BYTES).join(", ")}`, 400);
    }
    const target = { backend: "native" as const, sessionKey: sessionId };
    await this.dispatcher.assertTypable(this.scope, hostId, target);
    const row = (await this.deps.hosts.list(this.scope)).find((candidate) => candidate.id === hostId);
    const watched = (row?.sessions.find((session) => session.sessionId === sessionId)?.attached ?? 0) > 0;
    const sent = await this.terminal.client.pressKeys(await this.terminalCaller(), hostId, sessionId, bytes as string[], watched);
    this.deps.audit({ tool: "session_send_keys", target: { type: "host", id: hostId }, metadata: { backend: "native", sessionKey: sessionId, keyCount: keys.length, cols: sent.cols, rows: sent.rows } });
    return { hostId, sessionId, sent: sent.sent, cols: sent.cols, rows: sent.rows };
  }

  /*
   * Work claims (`docs/CLAIMS.md`). Every call passes `this.scope`: a session or claim in
   * another scope answers the same 404 as one that does not exist. Setting and releasing
   * act on a session, so they need the operate tier, and are audited with the repository,
   * the issue key, the stage and the number of patterns, never the patterns.
   */
  async claimsList(): Promise<unknown> {
    // A read key gets the seen overlaps without the address and the files: Git content (docs/MCP.md §2).
    return { claims: await this.claimTools.list(this.scope), seen: await this.claimTools.seen(this.scope, { gitContent: this.tier !== "read" }) };
  }

  async claimCheck(input: { repo: string; paths: string[]; asking?: SessionRef }): Promise<unknown> {
    const asking = input.asking ? { hostId: input.asking.hostId, ...sessionTarget(input.asking) } : null;
    return { overlaps: await this.claimTools.check(this.scope, { repo: input.repo, paths: input.paths, asking }) };
  }

  async claimSet(ref: SessionRef, input: ClaimSetInput): Promise<unknown> {
    this.assertTier("operate", "set a work claim");
    const owner = { hostId: ref.hostId, ...sessionTarget(ref) };
    const result = await this.claimTools.set(this.scope, owner, {
      repo: input.repo,
      issue: input.issue ?? null,
      branch: input.branch ?? null,
      paths: input.paths,
      stage: input.stage,
      ...(input.ttlSec !== undefined ? { ttlSec: input.ttlSec } : {}),
    });
    this.deps.audit({
      tool: "claim_set",
      target: { type: "claim", id: result.claim.id },
      metadata: { repo: result.claim.repo, issue: result.claim.issue, stage: result.claim.stage, patterns: result.claim.paths.length, hostId: ref.hostId, created: result.created },
    });
    return result;
  }

  async claimRelease(ref: SessionRef, repo: string): Promise<{ released: boolean; claimId: string }> {
    this.assertTier("operate", "release a work claim");
    const released = await this.claimTools.releaseOwn(this.scope, { hostId: ref.hostId, ...sessionTarget(ref) }, repo);
    this.deps.audit({
      tool: "claim_release",
      target: { type: "claim", id: released.id },
      metadata: { repo: released.repo, issue: released.issue, stage: released.stage, patterns: released.paths.length, hostId: ref.hostId },
    });
    return { released: true, claimId: released.id };
  }

  /*
   * Session notes (`docs/SESSION-NOTES.md`), in `this.scope` as everything here. They read and
   * write text left for one session, so all three need the operate tier. A note goes as the
   * token's person, and its audit names the session, the kind and the length: ⚠ NEVER THE TEXT.
   */
  async notesList(ref: SessionRef, input: { unreadOnly?: boolean }): Promise<unknown> {
    this.assertTier("operate", "read a session's notes");
    return this.noteTools.service.read(this.scope, { hostId: ref.hostId, ...sessionTarget(ref) }, input);
  }

  async noteSend(ref: SessionRef, text: string): Promise<{ id: string }> {
    this.assertTier("operate", "leave a note for a session");
    const target = { hostId: ref.hostId, ...sessionTarget(ref) };
    const name = (await this.noteTools.nameOf(this.identity.userId)) ?? "MCP";
    const note = await this.noteTools.service.send(this.scope, target, { kind: "person", key: `person:${this.identity.userId}`, name }, text);
    this.deps.audit({
      tool: "session_note_send",
      target: { type: "session", id: `${target.hostId}/${target.backend}/${target.sessionKey}` },
      metadata: { hostId: target.hostId, kind: note.kind, length: textLength(note.text) },
    });
    return { id: note.id };
  }

  async notesAck(ref: SessionRef, ids: string[]): Promise<{ marked: number }> {
    this.assertTier("operate", "mark a session's notes read");
    // Not audited, as the dashboard's mark-read is not: it changes what a count says, nothing else.
    return { marked: await this.noteTools.service.ack(this.scope, { hostId: ref.hostId, ...sessionTarget(ref) }, ids) };
  }

  /*
   * The fleet's notes, as the dashboard's chat page reads them. All of it needs operate, as every note tool does: the notes
   * belong to the tier that acts on sessions. ⚠ AUDITED WITH NUMBERS ONLY: never a note's text or the words searched for.
   */
  async notesCounts(): Promise<unknown> {
    this.assertTier("operate", "read the fleet's notes");
    const sessions = await this.noteTools.service.counts(this.scope);
    this.deps.audit({ tool: "session_notes_counts", metadata: { sessions: sessions.length } });
    return { sessions };
  }

  async notesHistory(filter: NotesHistoryFilter): Promise<unknown> {
    this.assertTier("operate", "read the fleet's notes");
    const page = await this.noteTools.service.history(this.scope, filter);
    this.deps.audit({ tool: "session_notes_history", metadata: { notes: page.notes.length } });
    return page;
  }

  async notesExchanges(filter: { q?: string; cursor?: string }): Promise<unknown> {
    this.assertTier("operate", "read the fleet's notes");
    const page = await this.noteTools.service.exchanges(this.scope, filter);
    this.deps.audit({ tool: "session_notes_exchanges", metadata: { exchanges: page.exchanges.length } });
    return page;
  }

  async notesAccepting(ref: SessionRef, accepting: boolean): Promise<{ accepting: boolean }> {
    this.assertTier("operate", "turn a session's notes on or off");
    const target = { hostId: ref.hostId, ...sessionTarget(ref) };
    await this.noteTools.service.setAccepting(this.scope, target, accepting);
    this.deps.audit({
      tool: "session_notes_accepting",
      target: { type: "session", id: `${target.hostId}/${target.backend}/${target.sessionKey}` },
      metadata: { hostId: target.hostId, accepting },
    });
    return { accepting };
  }

  /*
   * A session ended, renamed and read back, by the controller the REST routes call. A session somebody kept MCP out of
   * stays untouched: its own switch, the pause and the host's `dispatch: false` refuse all three. Reading also needs the
   * server's switch, as reading the screen does; ending and renaming type nothing and do not (`assertManageable`), so a
   * session `session_create` made can always be ended. The host is looked up in `this.scope` first.
   */
  async sessionTerminatePlan(ref: SessionRef, leaseId?: string): Promise<DestroyPlan> {
    this.assertTier("operate", "end a session");
    const target = sessionTarget(ref);
    await this.assertReachable(ref.hostId);
    await this.dispatcher.assertMayEnd(this.scope, ref.hostId, target, this.sessionCaller, leaseId ?? null);
    const session = await this.listedSession(ref.hostId, target);
    this.deps.audit({ tool: "session_terminate", target: { type: "host", id: ref.hostId }, metadata: { backend: target.backend, sessionKey: target.sessionKey, name: session.name, confirmed: false } });
    return {
      willDestroy: [{ type: "session", id: target.sessionKey, label: session.name, note: runningIn(session) }],
      reversible: false,
      retryWith: { hostId: ref.hostId, ...controlOf(target), ...(leaseId ? { leaseId } : {}), name: session.name, ...(typeof session.createdAt === "number" ? { createdAt: session.createdAt } : {}), confirm: true },
    };
  }

  async sessionTerminate(ref: SessionRef, seen: { name?: string; createdAt?: number }, leaseId?: string): Promise<{ ended: true; name: string }> {
    this.assertTier("operate", "end a session");
    const target = sessionTarget(ref);
    await this.assertReachable(ref.hostId);
    const { name, createdAt } = seen;
    if (name === undefined) throw new AppException("VALIDATION_FAILED", "Call without confirm first: retryWith carries the session's name", 400);
    const person = await this.asPerson();
    await this.dispatcher.holdToEnd(this.scope, ref.hostId, target, this.sessionCaller, leaseId ?? null, async () => {
      // ⚠ BY WHAT THE PLAN SHOWED: a tmux server that restarted numbers from $0 again, names too where nobody gave one.
      const session = await this.listedSession(ref.hostId, target);
      if (session.name !== name || (typeof session.createdAt === "number" && session.createdAt !== createdAt)) throw new AppException("SESSION_MAY_BE_ANOTHER", "The session under this id is not the one that was shown. Call without confirm and show the person again.", 409);
      await this.terminal.mux.terminate(person, ref.hostId, controlOf(target));
    });
    this.deps.audit({ tool: "session_terminate", target: { type: "host", id: ref.hostId }, metadata: { backend: target.backend, sessionKey: target.sessionKey, name, confirmed: true } });
    return { ended: true, name };
  }

  async sessionRename(ref: SessionRef, name: string): Promise<{ name: string }> {
    this.assertTier("operate", "rename a session");
    const target = sessionTarget(ref);
    await this.assertReachable(ref.hostId);
    await this.dispatcher.assertManageable(this.scope, ref.hostId, target);
    const renamed = await this.terminal.mux.rename(await this.asPerson(), ref.hostId, { ...controlOf(target), name });
    this.deps.audit({ tool: "session_rename", target: { type: "host", id: ref.hostId }, metadata: { backend: target.backend, sessionKey: target.sessionKey, name: renamed.name } });
    return { name: renamed.name };
  }

  async sessionHistory(ref: SessionRef, maxLines: number): Promise<SessionHistory> {
    this.assertTier("operate", "read a session's output");
    const target = sessionTarget(ref);
    await this.assertReachable(ref.hostId);
    await this.dispatcher.assertTypable(this.scope, ref.hostId, target);
    // `session` is what tmux is asked about, and its id names it there; the native engine goes by `sessionId`.
    const read = await this.terminal.mux.history(await this.asPerson(), ref.hostId, { ...controlOf(target), session: target.sessionKey });
    // Without colours, and without the empty rows under the last line written.
    const lines = parseAnsiLines(read.lines).map(historyText);
    const kept = lines.slice(-maxLines);
    // ⚠ THE COUNT, NEVER THE LINES: a screen holds whatever was printed on it.
    this.deps.audit({ tool: "session_history", target: { type: "host", id: ref.hostId }, metadata: { backend: target.backend, sessionKey: target.sessionKey, lineCount: kept.length } });
    return { lines: kept, reachedOldest: read.reachedOldest && kept.length === lines.length, screenOnly: read.screenOnly };
  }

  async sessionLeaseRenew(leaseId: string, ttlSec: number): Promise<SessionLeaseInfo> {
    this.assertTier("operate", "hold a session");
    const lease = await this.dispatcher.renewLease(this.scope, leaseId, ttlSec * 1000);
    this.deps.audit({ tool: "session_lease_renew", target: { type: "lease", id: leaseId }, metadata: { ttlSec } });
    return { leaseId: lease.leaseId, expiresAt: lease.expiresAt, intervenedAt: lease.intervenedAt, intervenedBy: lease.intervenedBy };
  }

  /** The session as its host last listed it. One made a moment ago is in no report yet, so the host is asked once. */
  private async listedSession(hostId: string, target: { backend: "native" | "tmux"; sessionKey: string }, scope = this.scope): Promise<MuxSession> {
    const listed = async (): Promise<MuxSession | undefined> => {
      const row = (await this.deps.hosts.list(scope)).find((candidate) => candidate.id === hostId);
      return row?.sessions.find((session) => sessionKeyOf(session, target.backend) === target.sessionKey);
    };
    const found = (await listed()) ?? ((await this.terminal.report(hostId)) ? await listed() : undefined);
    if (!found) throw new AppException("SESSION_NOT_FOUND", "The host lists no such session. Read host_sessions again.", 404);
    return found;
  }

  /** The token's person, as the controller's scope check names a signed-in person (`workflows/run-sessions.ts`). */
  private async asPerson(): Promise<AuthSession> {
    const name = await this.terminal.nameOf(this.identity.userId);
    return { user: { id: this.identity.userId, name }, session: { activeOrganizationId: this.scope.startsWith("personal:") ? null : this.scope } } as AuthSession;
  }

  private get noteTools(): FleetNoteTools {
    if (!this.deps.notes) {
      throw Object.assign(new Error("Session notes are not available on this server"), { code: "NOTES_UNAVAILABLE" });
    }
    return this.deps.notes;
  }

  // ---------------------------------------------------------------- fleet settings, AI programs, AIs

  /** The admin tier and the settings form's own guard; a refusal of the person or the key is audited. */
  private async assertFleetAdmin(tool: string, what: string): Promise<void> {
    this.assertTier("admin", what);
    try {
      await this.admin.assertMayManageFleet({ userId: this.identity.userId, scopeId: this.scope, keyId: this.identity.keyId, tier: this.tier });
    } catch (error) {
      if (error instanceof AppException) this.deps.audit({ tool, metadata: { refused: error.code } });
      throw error;
    }
  }

  /** As `GET /fleet/settings` answers any member. */
  async fleetSettings(): Promise<FleetSettings> {
    return this.admin.fleetSettings.resolve(this.scope);
  }

  private async checkedFleetSettings(change: FleetSettingsChange): Promise<Partial<FleetSettings>> {
    await this.assertFleetAdmin("fleet_settings_set", "change the fleet settings");
    // A token does not say who may hold tokens: refused whole, whatever the value, as app_flags_set refuses mcpEnabled.
    if (change.mcpUserTokens !== undefined) {
      this.deps.audit({ tool: "fleet_settings_set", target: { type: "fleet-settings" }, metadata: { refused: "MCP_FLAG_LOCKED" } });
      throw new AppException("MCP_FLAG_LOCKED", "mcpUserTokens: only a person on the settings page switches fleet-wide MCP tokens", 403, { locked: ["mcpUserTokens"] });
    }
    if (Object.values(change).every((value) => value === undefined)) {
      throw new AppException("VALIDATION_ERROR", "Give at least one setting", 400);
    }
    const update = dto(UpdateFleetSettingsDto, change);
    assertStorable({ gitRoots: change.gitRoots ?? null, usageProviders: change.usageProviders ?? null });
    return update;
  }

  async fleetSettingsSetPlan(change: FleetSettingsChange): Promise<DestroyPlan | null> {
    const update = await this.checkedFleetSettings(change);
    const items = fleetSettingsLosses(await this.admin.fleetSettings.resolve(this.scope), update);
    if (items.length === 0) return null;
    this.deps.audit({ tool: "fleet_settings_set", target: { type: "fleet-settings" }, metadata: { fields: Object.keys(change), dryRun: true, confirmed: false } });
    return { willDestroy: items, reversible: false, retryWith: { ...change, confirm: true } };
  }

  async fleetSettingsSet(change: FleetSettingsChange): Promise<FleetSettings> {
    const update = await this.checkedFleetSettings(change);
    const settings = await this.admin.fleetSettings.update(this.scope, update);
    this.deps.audit({ tool: "fleet_settings_set", target: { type: "fleet-settings" }, metadata: { fields: Object.keys(change), settings } });
    return settings;
  }

  private async definedProgram(programId: string): Promise<AiProgramView> {
    const row = (await this.admin.programs.list(this.scope)).find((candidate) => candidate.spec.id === programId);
    if (!row) throw new AppException("AI_PROGRAM_NOT_FOUND", "AI program not found", 404);
    return row;
  }

  async aiProgramCreate(input: AiProgramInput): Promise<AiProgramView> {
    await this.assertFleetAdmin("ai_program_create", "define AI programs");
    const made = await this.admin.programs.create(this.scope, dto(AiProgramDto, input));
    this.deps.audit({ tool: "ai_program_create", target: { type: "ai-program", id: made.id, label: made.spec.id }, metadata: { command: made.spec.command } });
    return made;
  }

  async aiProgramUpdate(programId: string, change: Partial<Omit<AiProgramInput, "id">>): Promise<AiProgramView> {
    await this.assertFleetAdmin("ai_program_update", "change AI programs");
    const row = await this.definedProgram(programId);
    const saved = await this.admin.programs.update(this.scope, row.id, dto(AiProgramDto, { ...row.spec, ...change }));
    this.deps.audit({ tool: "ai_program_update", target: { type: "ai-program", id: saved.id, label: saved.spec.id }, metadata: { command: saved.spec.command, fields: Object.keys(change) } });
    return saved;
  }

  async aiProgramDelete(programId: string): Promise<{ deleted: AiProgramSpec }> {
    await this.assertFleetAdmin("ai_program_delete", "delete AI programs");
    const row = await this.definedProgram(programId);
    await this.admin.programs.remove(this.scope, row.id);
    this.deps.audit({ tool: "ai_program_delete", target: { type: "ai-program", id: row.id, label: row.spec.id } });
    return { deleted: row.spec };
  }

  private get aiRegistry(): NonNullable<FleetWorkflowTools["ais"]> {
    const { ais } = this.workflows;
    if (!ais) throw new AppException("WORKFLOWS_UNAVAILABLE", "This server does not manage the AIs of workflows", 503);
    return ais;
  }

  async aiCreate(input: AiRegistrationInput): Promise<unknown> {
    await this.assertFleetAdmin("ai_create", "add an AI");
    const { change, ...made } = await this.aiRegistry.create(this.scope, input, this.identity.userId);
    this.deps.audit({ tool: "ai_create", target: { type: "ai", id: made.ai.id, label: made.ai.key }, metadata: { ...change } });
    return made;
  }

  async aiUpdatePlan(key: string, change: AiRegistrationChange): Promise<DestroyPlan | null> {
    await this.assertFleetAdmin("ai_update", "change an AI");
    if (change.enabled !== false) return null;
    const ai = (await this.aiRegistry.list(this.scope)).find((candidate) => candidate.key === key);
    // Unknown, or off already: the change itself answers.
    if (!ai?.enabled) return null;
    const items = aiUseItems(await this.aiRegistry.uses(this.scope, key));
    if (items.length === 0) return null;
    this.deps.audit({ tool: "ai_update", target: { type: "ai", id: ai.id, label: key }, metadata: { dryRun: true, confirmed: false } });
    return { willDestroy: items, reversible: true, retryWith: { key, ...change, confirm: true } };
  }

  async aiUpdate(key: string, change: AiRegistrationChange, confirm: boolean): Promise<unknown> {
    await this.assertFleetAdmin("ai_update", "change an AI");
    const { ai, change: changed } = await this.aiRegistry.update(this.scope, key, change, this.identity.userId, confirm);
    this.deps.audit({ tool: "ai_update", target: { type: "ai", id: ai.id, label: ai.key }, metadata: { ...changed } });
    return { ai };
  }

  async aiDeletePlan(key: string): Promise<DestroyPlan | null> {
    await this.assertFleetAdmin("ai_delete", "delete an AI");
    const items = aiUseItems(await this.aiRegistry.uses(this.scope, key));
    if (items.length === 0) return null;
    this.deps.audit({ tool: "ai_delete", target: { type: "ai", label: key }, metadata: { dryRun: true, confirmed: false } });
    return { willDestroy: items, reversible: false, retryWith: { key, confirm: true } };
  }

  async aiDelete(key: string, confirm: boolean): Promise<unknown> {
    await this.assertFleetAdmin("ai_delete", "delete an AI");
    const { change, ...gone } = await this.aiRegistry.remove(this.scope, key, this.identity.userId, confirm);
    this.deps.audit({ tool: "ai_delete", target: { type: "ai", id: gone.id, label: gone.key }, metadata: { ...change, lists: gone.lists } });
    return gone;
  }

  async aiRested(key: string): Promise<unknown> {
    await this.assertFleetAdmin("ai_rested", "let an AI be used again");
    const woken = await this.aiRegistry.rested(this.scope, key);
    this.deps.audit({ tool: "ai_rested", target: { type: "ai", id: woken.id, label: woken.key }, metadata: { hosts: woken.hosts } });
    return woken;
  }

  // ---------------------------------------------------------------- a run's output and clean-up, lock groups

  async workflowStepOutput(runId: string, stepId: string, since?: string): Promise<{ output: LiveStepView }> {
    // As the REST route: a read credential does not get what a command printed.
    this.assertTier("operate", "read a command's output");
    const { service, liveOutput } = this.workflows;
    if (!liveOutput) throw new AppException("WORKFLOWS_UNAVAILABLE", "This server cannot send a running command's output", 503);
    const step = await service.stepOfRun(this.scope, runId, stepId);
    return { output: liveStepView(step, liveOutput, { withheld: !readsHostPaths(this.tier), since }) };
  }

  async workflowCleanupStopPlan(runId: string): Promise<DestroyPlan> {
    this.assertTier("operate", "stop a clean-up");
    const run = await this.workflows.service.getRun(this.scope, runId);
    const actor = await this.workflowActor();
    // The service's own two refusals, so the dry run does not offer what the confirmed call refuses.
    if (run.ownerId !== actor.id && !actor.canManage) throw new AppException("WORKFLOW_FORBIDDEN", "Only the workflow's owner or a fleet administrator can do this", 403);
    if (run.cleanup.status !== "running") throw new AppException("CLEANUP_NOT_RUNNING", "This run has no clean-up running", 409, { cleanupStatus: run.cleanup.status });
    this.deps.audit({ tool: "workflow_cleanup_stop", target: { type: "workflow-run", id: runId }, metadata: { dryRun: true, confirmed: false } });
    return {
      willDestroy: [{ type: "cleanup", id: runId, note: "its open steps are cancelled; what the remaining steps would have removed or released stays" }],
      reversible: false,
      retryWith: { runId, confirm: true },
    };
  }

  async workflowCleanupStop(runId: string): Promise<unknown> {
    this.assertTier("operate", "stop a clean-up");
    const run = await this.workflows.service.stopCleanup(this.scope, runId, await this.workflowActor());
    this.deps.audit({ tool: "workflow_cleanup_stop", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId } });
    return { run: runForReader(run, readsHostPaths(this.tier)) };
  }

  async workflowGroups(): Promise<unknown> {
    return { groups: await this.workflows.service.lockGroups(this.scope) };
  }

  // ---------------------------------------------------------------- the person's own screens and notices

  private get account(): FleetAccountTools {
    if (!this.deps.account) throw new AppException("ACCOUNT_TOOLS_UNAVAILABLE", "Screen settings are not available from this server's MCP endpoint", 503);
    return this.deps.account;
  }

  private async reachableHosts(): Promise<Set<string>> {
    return new Set((await this.deps.hosts.list(this.scope)).map((host) => host.id));
  }

  /** A person's screens may name hosts of other scopes: what is given names the token's only. */
  async preferences(): Promise<unknown> {
    const { prefs, locale } = this.account;
    const [view, reachable, language] = await Promise.all([
      prefs.read(this.identity.userId),
      this.reachableHosts(),
      locale.read(this.identity.userId),
    ]);
    const hostPrefs = Object.fromEntries(Object.entries(view.hostPrefs).filter(([hostId]) => reachable.has(hostId)));
    return { locale: language, layouts: view.layouts.map((layout) => scopedLayout(layout, reachable)), hostPrefs };
  }

  async layoutCreate(label: string, payload: Record<string, unknown>): Promise<LayoutView> {
    this.assertTier("operate", "change your screens");
    assertStorable({ payload }, LAYOUT_WALK);
    const layout = await this.account.prefs.createLayout(this.identity.userId, label, payload);
    // The layout's name only: what is on a screen is not the trail's.
    this.deps.audit({ tool: "layout_create", target: { type: "layout", id: layout.name } });
    return layout;
  }

  async layoutUpdate(name: string, change: LayoutChangeInput): Promise<LayoutView> {
    this.assertTier("operate", "change your screens");
    const { label, payload, baseRevision } = change;
    const { prefs } = this.account;
    // One write a call: a rename moves the revision the contents were made on.
    if ((label === undefined) === (payload === undefined)) throw new AppException("VALIDATION_ERROR", "Give label or payload, one of the two", 400);
    const reachable = await this.reachableHosts();
    let layout: LayoutView;
    if (label !== undefined) {
      layout = await prefs.renameLayout(this.identity.userId, name, label);
    } else {
      if (baseRevision === undefined) throw new AppException("VALIDATION_ERROR", "A payload needs baseRevision, the revision preferences_get gave", 400);
      assertStorable({ payload }, LAYOUT_WALK);
      const stored = (await prefs.read(this.identity.userId)).layouts.find((row) => row.name === name);
      // Saving over a layout that was not given whole would drop what was left out.
      if (stored?.revision === baseRevision && layoutInScope(stored.payload, reachable).partial) {
        throw new AppException("LAYOUT_OUT_OF_SCOPE", "This layout also holds hosts outside this token's scope; save its contents on the dashboard", 409);
      }
      layout = await prefs.saveScreenLayout(this.identity.userId, name, payload ?? {}, undefined, null, baseRevision).catch(withoutStoredLayout);
    }
    this.deps.audit({ tool: "layout_update", target: { type: "layout", id: name }, metadata: { fields: [label === undefined ? "payload" : "label"] } });
    return scopedLayout(layout, reachable);
  }

  async layoutDeletePlan(name: string): Promise<DestroyPlan> {
    this.assertTier("operate", "change your screens");
    const { prefs } = this.account;
    if (name === DEFAULT_LAYOUT_NAME) throw new AppException("LAYOUT_BUILT_IN", "The built-in layout cannot be deleted", 409);
    const row = (await prefs.read(this.identity.userId)).layouts.find((layout) => layout.name === name);
    if (!row) throw new AppException("LAYOUT_NOT_FOUND", "Layout not found", 404);
    const { partial } = layoutInScope(row.payload, await this.reachableHosts());
    const note = partial ? { note: "it also holds settings for hosts outside this token's scope, deleted with it" } : {};
    this.deps.audit({ tool: "layout_delete", target: { type: "layout", id: name }, metadata: { dryRun: true, confirmed: false } });
    return { willDestroy: [{ type: "layout", id: name, label: layoutLabel(row), ...note }], reversible: false, retryWith: { name, confirm: true } };
  }

  async layoutDelete(name: string): Promise<{ name: string }> {
    this.assertTier("operate", "change your screens");
    const gone = await this.account.prefs.removeLayout(this.identity.userId, name);
    this.deps.audit({ tool: "layout_delete", target: { type: "layout", id: name } });
    return gone;
  }

  async hostWidgetsSet(hostId: string, widgets: Record<string, unknown> | null): Promise<unknown> {
    this.assertTier("operate", "change your screens");
    const { prefs } = this.account;
    // The service looks the host up in the scope first, so another scope's host is not found.
    if (widgets === null) await prefs.deleteHostPref(this.identity.userId, this.scope, hostId);
    else {
      assertStorable({ widgets }, LAYOUT_WALK);
      await prefs.putHostPref(this.identity.userId, this.scope, hostId, widgets);
    }
    this.deps.audit({ tool: "host_widgets_set", target: { type: "host", id: hostId }, metadata: { cleared: widgets === null } });
    return { hostId, widgets };
  }

  async languageSet(locale: string | null): Promise<{ locale: string | null }> {
    this.assertTier("operate", "change your language");
    const next = normalizeUserLocale(locale);
    await this.account.locale.write(this.identity.userId, next);
    this.deps.audit({ tool: "language_set", metadata: { locale: next } });
    return { locale: next };
  }

  async notifications(after?: string): Promise<unknown> {
    // A notice holds text from terminal programs: not for a read credential.
    this.assertTier("operate", "read notices");
    // Who may answer an approval is who sees it, as on `GET /notifications`.
    return this.account.feed.page(this.scope, after ?? null, { id: this.identity.userId, canManage: this.tier === "admin" });
  }

  async vmProviderCatalog(providerId: string): Promise<unknown> {
    const { vm } = this;
    await this.admin.assertMayReadFleetSetup(this.identity.userId, this.scope);
    return vm.catalog(this.scope, providerId);
  }

  private get claimTools(): FleetClaimTools {
    if (!this.deps.claims) {
      throw Object.assign(new Error("Work claims are not available on this server"), { code: "CLAIMS_UNAVAILABLE" });
    }
    return this.deps.claims;
  }

  private get terminal(): FleetTerminalTools {
    if (!this.deps.terminal) {
      throw Object.assign(new Error("Terminals cannot be opened from this server's MCP endpoint"), { code: "TERMINAL_UNAVAILABLE" });
    }
    return this.deps.terminal;
  }

  /** The token's person, as a terminal's audit names a person. */
  private async terminalCaller(): Promise<{ userId: string; userName: string | null; scopeId: string; clientAddress?: string }> {
    return {
      userId: this.identity.userId,
      userName: await this.terminal.nameOf(this.identity.userId),
      scopeId: this.scope,
      ...(this.deps.clientAddress ? { clientAddress: this.deps.clientAddress } : {}),
    };
  }

  private get dispatcher(): FleetSessionTools {
    if (!this.deps.sessions) {
      throw Object.assign(new Error("Automated input is not available on this server"), { code: "AUTOMATION_UNAVAILABLE" });
    }
    return this.deps.sessions;
  }

  private get sessionCaller(): { id: string; name: string; via: "mcp" } {
    return { id: this.identity.userId, name: "MCP", via: "mcp" };
  }

  /** What comes over MCP is a key's change, whoever the key belongs to. */
  private get switchCaller(): SwitchCaller {
    return { id: this.identity.userId, name: "MCP", by: this.tier === "admin" ? "admin-key" : "key" };
  }

  private async dispatch(
    tool: string,
    ref: SessionRef,
    action: "send" | "start" | "screen",
    request: Record<string, unknown>,
    leaseId: string | undefined,
  ): Promise<DispatchOutcome> {
    const target = sessionTarget(ref);
    const row = await this.dispatcher.submit({
      organizationId: this.scope,
      hostId: ref.hostId,
      target,
      action,
      request,
      caller: this.sessionCaller,
      leaseId: leaseId ?? null,
    });
    // ⚠ LENGTH, NEVER THE TEXT — the same rule as run_command's arguments.
    this.deps.audit({
      tool,
      target: { type: "host", id: ref.hostId },
      metadata: { dispatchId: row.id, backend: target.backend, sessionKey: target.sessionKey, textBytes: row.textBytes, program: request.program, permissionMode: request.permissionMode },
    });
    return outcomeOf(await this.dispatcher.waitFor(this.scope, row.id, SESSION_TOOL_WAIT_MS));
  }

  // ---------------------------------------------------------------- workflows

  private get workflows(): FleetWorkflowTools {
    if (!this.deps.workflows) {
      throw Object.assign(new Error("Workflows are not available on this server"), { code: "WORKFLOWS_UNAVAILABLE" });
    }
    return this.deps.workflows;
  }

  private actor: Promise<WorkflowActor> | null = null;

  /**
   * The token's person, with the authority the token has now.
   *
   * ⚠ `canManage` IS THE EFFECTIVE ADMIN TIER, and it is the only thing the service asks.
   * What the dashboard reserves for a fleet administrator (a CLI that asks before nothing,
   * a webhook that starts without approval, another person's workflow) the service checks
   * against it — the same check, not a second copy here, so an operate token cannot do
   * through MCP what its person could not do on the page without being an administrator.
   *
   * ⚠ THE NAME IS THE PERSON'S, as on the page. It is stored: a workflow keeps its owner's
   * name, a version who saved it, a run who started and changed it. A constant like "MCP"
   * there would name nobody for good; that it came through a token is the audit's to say.
   */
  private workflowActor(): Promise<WorkflowActor> {
    this.actor ??= this.workflows.nameOf(this.identity.userId).then((name) => ({
      id: this.identity.userId,
      name: cutText(name ?? this.identity.userId, 255),
      canManage: this.tier === "admin",
      // A run this starts remembers the key, and the key is refused on that run's approvals.
      viaKey: { id: this.identity.keyId, name: this.identity.keyName },
    }));
    return this.actor;
  }

  async workflowsList(period?: number): Promise<unknown> {
    const workflows = await this.workflows.service.list(this.scope, period);
    return { workflows: this.tier === "read" ? workflows.map(workflowForReadKey) : workflows };
  }

  async workflowGet(workflowId: string): Promise<unknown> {
    const { service } = this.workflows;
    const workflow = await service.get(this.scope, workflowId);
    return { workflow: this.tier === "read" ? workflowForReadKey(workflow) : workflow, versions: await service.versions(this.scope, workflowId) };
  }

  async workflowExport(workflowId: string, version?: number, positions?: "omit"): Promise<unknown> {
    const definition = await this.workflows.service.definition(this.scope, workflowId, version);
    const shown = this.tier === "read" ? definitionForReadKey(definition) : definition;
    return positions === "omit" ? withoutPositions(shown) : shown;
  }

  /** Reads only: the service's trace touches no engine but, asked to, its pattern evaluator, writes nothing and audits nothing, as the route's. */
  async workflowTrace(workflowId: string, input: WorkflowTraceInput): Promise<unknown> {
    // ⚠ FIRST: the walk over what the caller gave and the key's own budget, before the service does anything with either.
    assertTraceCaller(input);
    MCP_TRACE_METER.take(this.identity.keyId);
    const { outputs, subject, subjectUrl, ...rest } = input;
    return { trace: await this.workflows.service.trace(this.scope, workflowId, { ...rest, ...subjectGiven(subject, subjectUrl), given: traceGivenOf(outputs) }, { hostPaths: readsHostPaths(this.tier), readKey: this.tier === "read" }) };
  }

  /**
   * ⚠ A KEY THAT MAY NOT APPROVE SAVES A WORKFLOW TURNED OFF. The gate on an existing workflow
   * holds (workflowUpdate), but a key could save a copy without it and turn the person's off:
   * the same runs, and nobody asked. Measured on 2026-12-11, in good faith — a rewrite the gate
   * refused went in as a new workflow. Turning one on lets runs start with nobody there, which
   * is the decision the workflow:approve scope stands for, so it needs that scope
   * (workflowSetEnabled). A person turns it on from the workflows page.
   */
  async workflowCreate(input: { definition: Record<string, unknown>; schedule?: WorkflowScheduleInput }): Promise<unknown> {
    const { definition, schedule } = withSchedule(input.definition, input.schedule);
    // A new workflow has no approval to weaken, but it may not bring a grant of its own.
    try {
      await assertSaveKeepsGate(this.workflows.service, this.scope, null, definition);
    } catch (error) {
      this.deps.audit({ tool: "workflow_create", target: { type: "workflow" }, metadata: { refused: "APPROVAL_NEEDS_PERSON" } });
      throw error;
    }
    const enabled = this.identity.canApprove;
    const created = await this.workflows.service.create(this.scope, await this.workflowActor(), definition, { enabled });
    this.deps.audit({ tool: "workflow_create", target: { type: "workflow", id: created.id, label: created.name }, metadata: { version: created.currentVersion, nodes: created.definition.nodes.length, enabled } });
    return { workflow: created, ...(schedule ? { schedule } : {}), ...(enabled ? {} : { note: ENABLE_NOTE }) };
  }

  /**
   * ⚠ A NEW VERSION MAY NOT WEAKEN AN APPROVAL THE CURRENT ONE HAS. Runs take the version
   * they start with, so a version that drops or routes around a gate is a run with no gate,
   * started by the same token a moment later. A document the parser refuses goes on to the
   * service, which answers with its issues.
   */
  async workflowUpdate(workflowId: string, input: { definition: Record<string, unknown>; schedule?: WorkflowScheduleInput }): Promise<unknown> {
    const { service } = this.workflows;
    const { definition, schedule } = withSchedule(input.definition, input.schedule);
    try {
      await assertSaveKeepsGate(service, this.scope, workflowId, definition);
    } catch (error) {
      if (error instanceof AppException && error.code === "APPROVAL_NEEDS_PERSON") {
        this.deps.audit({ tool: "workflow_update", target: { type: "workflow", id: workflowId }, metadata: { refused: "APPROVAL_NEEDS_PERSON" } });
      }
      throw error;
    }
    const updated = await service.update(this.scope, workflowId, await this.workflowActor(), definition);
    this.deps.audit({ tool: "workflow_update", target: { type: "workflow", id: updated.id, label: updated.name }, metadata: { version: updated.currentVersion, nodes: updated.definition.nodes.length } });
    return { workflow: updated, ...(schedule ? { schedule } : {}) };
  }

  async workflowSetEnabled(workflowId: string, enabled: boolean): Promise<unknown> {
    if (enabled && !this.identity.canApprove) {
      this.deps.audit({ tool: "workflow_set_enabled", target: { type: "workflow", id: workflowId }, metadata: { enabled, refused: "APPROVAL_KEY_NOT_ALLOWED" } });
      throw enableKeyNotAllowed();
    }
    const updated = await this.workflows.service.setEnabled(this.scope, workflowId, await this.workflowActor(), enabled);
    this.deps.audit({ tool: "workflow_set_enabled", target: { type: "workflow", id: updated.id, label: updated.name }, metadata: { enabled } });
    return { workflow: updated };
  }

  async workflowIssuesList(workflowId: string, filter: { search?: string; stage?: string; cursor?: string; limit?: number }): Promise<unknown> {
    return this.workflows.service.issues(this.scope, workflowId, filter, this.tier === "read");
  }

  async workflowIssueForgetPlan(workflowId: string, subject: string, names?: string[]): Promise<DestroyPlan> {
    const input = { subject, ...(names ? { names } : {}) };
    const plan = await this.workflows.service.forgetIssue(this.scope, workflowId, await this.workflowActor(), input, true);
    return {
      willDestroy: [
        ...plan.names.map((name) => ({ type: "issue-value", id: subject, label: name })),
        ...(names ? [] : [{ type: "issue-tries", id: subject }]),
      ],
      reversible: false,
      retryWith: { workflowId, ...input, confirm: true },
    };
  }

  async workflowIssueForget(workflowId: string, subject: string, names?: string[]): Promise<unknown> {
    if (this.tier === "read") throw new AppException("TIER_INSUFFICIENT", "Forgetting issue values requires operate", 403);
    const result = await this.workflows.service.forgetIssue(this.scope, workflowId, await this.workflowActor(), { subject, ...(names ? { names } : {}) });
    this.deps.audit({ tool: "workflow_issue_forget", target: { type: "workflow", id: workflowId }, metadata: { subject, names: result.names } });
    return { issue: result.issue };
  }

  async workflowDeletePlan(workflowId: string): Promise<DestroyPlan> {
    const { service } = this.workflows;
    const workflow = await service.get(this.scope, workflowId);
    const versions = await service.versions(this.scope, workflowId);
    const runs = await service.listRuns(this.scope, { workflowId, limit: 200 });
    const open = runs.filter((run) => ["pending", "queued", "running", "paused", "needs-attention"].includes(run.status)).length;
    this.deps.audit({ tool: "workflow_delete", target: { type: "workflow", id: workflowId, label: workflow.name }, metadata: { dryRun: true, confirmed: false } });
    return {
      willDestroy: [
        { type: "workflow", id: workflowId, label: workflow.name },
        { type: "workflow-version", count: versions.length },
        { type: "workflow-run", count: runs.length, note: `${runs.length >= 200 ? "at least " : ""}every run's history and steps go with it` },
        ...(open > 0 ? [{ type: "open-run", count: open, note: "the delete is refused until these are cancelled (workflow_run_cancel)" }] : []),
      ],
      reversible: false,
      retryWith: { workflowId, confirm: true },
    };
  }

  async workflowDelete(workflowId: string): Promise<{ id: string; name: string }> {
    const removed = await this.workflows.service.remove(this.scope, workflowId, await this.workflowActor());
    this.deps.audit({ tool: "workflow_delete", target: { type: "workflow", id: removed.id, label: removed.name }, metadata: { dryRun: false, confirmed: true } });
    return removed;
  }

  /**
   * The service starts it as the dashboard's button does — including a start approval: a
   * workflow that asks before each start leaves the run `pending` for a person.
   */
  async workflowRunStart(workflowId: string, inputs: Record<string, unknown>, options: { dryRun?: boolean; dryRunFiles?: boolean; subject?: { key: string; url?: string } } = {}): Promise<WorkflowRunStarted> {
    const { service, enabled } = this.workflows;
    if (!(await enabled())) throw Object.assign(new Error("Workflows are turned off on this server"), { code: "WORKFLOWS_DISABLED" });
    const dryRun = options.dryRun === true;
    const dryRunFiles = options.dryRunFiles === true;
    const run = await service.runManual(this.scope, workflowId, await this.workflowActor(), inputs, {
      // ⚠ Only a key that may approve can run what is turned off; see the rule on workflowCreate.
      allowDisabled: this.identity.canApprove,
      ...(dryRun ? { dryRun } : {}),
      ...(dryRunFiles ? { dryRunFiles } : {}),
      subject: options.subject ? { key: options.subject.key, url: options.subject.url ?? null } : null,
    });
    // Input keys are recorded, their values are not: an input can be a prompt.
    this.deps.audit({
      tool: "workflow_run_start",
      target: { type: "workflow", id: workflowId },
      metadata: { runId: run.id, status: run.status, inputKeys: Object.keys(inputs).slice(0, 32), ...(dryRun ? { dryRun } : {}), ...(dryRunFiles ? { dryRunFiles } : {}) },
    });
    return { run };
  }

  /**
   * What continuing would do, when the step it starts from types into a session; null when it
   * types into none. Refused as the continue would be (a step not finished, a session gone), so
   * a model hears the refusal before it asks a person anything.
   */
  async workflowRunContinuePlan(runId: string, nodeId: string): Promise<DestroyPlan | null> {
    const preview = await this.heldToGate("workflow_run_continue", runId, { nodeId }, async () => {
      await this.assertContinueKept(runId, nodeId);
      return this.workflows.service.continuePreview(this.scope, runId, await this.workflowActor(), nodeId, { allowDisabled: this.identity.canApprove });
    });
    if (!preview.confirm) return null;
    this.deps.audit({ tool: "workflow_run_continue", target: { type: "workflow-run", id: runId }, metadata: { nodeId, dryRun: true, confirmed: false } });
    const session = preview.session ? `${preview.session.hostLabel ?? "?"} / ${preview.session.sessionName}` : undefined;
    return {
      willDestroy: [
        { type: "session-input", ...(session ? { label: session } : {}), note: `${nodeId} (${preview.nodeType}) types into this session or starts a program there; a person may be using it` },
        { type: "carried-step", count: preview.carried.length, note: preview.carried.length > 0 ? `not run again: ${preview.carried.join(", ")}` : "nothing is carried over" },
        { type: "step-run-again", count: preview.runs.length, note: `run again: ${preview.runs.join(", ")}` },
      ],
      reversible: false,
      retryWith: { runId, nodeId, confirm: true },
    };
  }

  /** A new run that continues an ended one; the dashboard's button does the same through the same service. */
  async workflowRunContinue(runId: string, nodeId: string, confirm: boolean): Promise<WorkflowRunStarted> {
    const { service, enabled } = this.workflows;
    if (!(await enabled())) throw Object.assign(new Error("Workflows are turned off on this server"), { code: "WORKFLOWS_DISABLED" });
    const run = await this.heldToGate("workflow_run_continue", runId, { nodeId }, async () => {
      await this.assertContinueKept(runId, nodeId);
      // ⚠ Only a key that may approve can run what is turned off, as for a start.
      return service.continueRun(this.scope, runId, await this.workflowActor(), { nodeId, confirm }, { allowDisabled: this.identity.canApprove });
    });
    this.deps.audit({ tool: "workflow_run_continue", target: { type: "workflow-run", id: run.id }, metadata: { workflowId: run.workflowId, fromRunId: runId, nodeId, status: run.status, confirmed: confirm } });
    return { run };
  }

  /** A key without the approval right continues no run past an approval nobody granted in it (`assertContinueKeepsGate`). */
  private async assertContinueKept(runId: string, nodeId: string): Promise<void> {
    if (!this.identity.canApprove) await assertContinueKeepsGate(this.workflows.service, this.scope, runId, nodeId);
  }

  /** Runs `act`, which may take a run past an approval; a refusal for that leaves an audit row, as over REST. */
  private async heldToGate<T>(tool: string, runId: string, metadata: Record<string, unknown>, act: () => Promise<T>): Promise<T> {
    try {
      return await act();
    } catch (error) {
      if (error instanceof AppException && GATE_REFUSALS.has(error.code)) {
        this.deps.audit({ tool, target: { type: "workflow-run", id: runId }, metadata: { ...metadata, refused: error.code } });
      }
      throw error;
    }
  }

  async workflowRunsList(filter: { workflowId?: string; status?: string; subject?: string; includeDry?: boolean; limit?: number; includeCheckOnly?: boolean }): Promise<unknown> {
    const status = filter.status === "open" ? "open" : RUN_STATUSES.find((value) => value === filter.status);
    return {
      ...runsForReader(await this.workflows.service.listRunsPage(this.scope, {
        showCheckOnly: filter.includeCheckOnly === true,
        ...(filter.workflowId ? { workflowId: filter.workflowId } : {}),
        ...(filter.subject ? { subject: filter.subject } : {}),
        ...(filter.includeDry === true ? { includeDry: true } : {}),
        ...(status ? { status } : {}),
        limit: filter.limit ?? 20,
      }), this.tier === "read"),
    };
  }

  async workflowRunGet(runId: string): Promise<unknown> {
    const run = runForReader(await this.workflows.service.getRun(this.scope, runId), readsHostPaths(this.tier));
    // A read credential gets a run's status, not the text a host or an outside caller put in it.
    return this.tier === "read" ? runForReadKey(run) : run;
  }

  async workflowRunCancel(runId: string, revision?: number, interrupt?: boolean): Promise<unknown> {
    const run = await this.workflows.service.cancelRun(this.scope, runId, await this.workflowActor(), revision, interrupt);
    this.deps.audit({ tool: "workflow_run_cancel", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId } });
    return { run };
  }

  async workflowRunPause(runId: string, revision: number): Promise<unknown> {
    const run = await this.workflows.service.pauseRun(this.scope, runId, await this.workflowActor(), revision);
    this.deps.audit({ tool: "workflow_run_pause", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId, revision: run.revision } });
    return { run: runForReader(run, readsHostPaths(this.tier)) };
  }

  async workflowRunResume(runId: string, revision: number): Promise<unknown> {
    const run = await this.workflows.service.resumeRun(this.scope, runId, await this.workflowActor(), revision);
    this.deps.audit({ tool: "workflow_run_resume", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId, revision: run.revision } });
    return { run: runForReader(run, readsHostPaths(this.tier)) };
  }

  /** Who asks for what is a signed-in person's or a key's with `runs:override`; the service asks for the permission. */
  private async overridingActor(): Promise<WorkflowActor> {
    return { ...(await this.workflowActor()), ...(this.deps.allowed ? { allowed: this.deps.allowed } : {}) };
  }

  async workflowRunStartNowPlan(runId: string, revision: number): Promise<DestroyPlan> {
    const { group, workflowId } = await this.workflows.service.overridePreview(this.scope, runId, null, await this.overridingActor());
    this.deps.audit({ tool: "workflow_run_start_now", target: { type: "workflow-run", id: runId }, metadata: { workflowId, dryRun: true, confirmed: false } });
    const waits = group?.state === "waiting";
    return {
      willDestroy: [
        { type: "lock-group-turn", ...(group ? { label: group.name } : {}), note: waits ? "the run starts now, while the runs ahead of it keep what they have: both may change the same thing at once" : "this run is not waiting for a lock group, so the call would be refused (GROUP_NOT_WAITING)" },
        ...(waits ? [{ type: "run-ahead", count: group.blockedBy.length, note: `passed over: ${group.blockedBy.map(({ runId: ahead }) => ahead).join(", ") || "none"}` }] : []),
      ],
      reversible: false,
      retryWith: { runId, revision, confirm: true },
    };
  }

  async workflowRunStartNow(runId: string, revision: number): Promise<unknown> {
    const { service, enabled } = this.workflows;
    if (!(await enabled())) throw Object.assign(new Error("Workflows are turned off on this server"), { code: "WORKFLOWS_DISABLED" });
    const { run, ahead, used } = await service.startNow(this.scope, runId, await this.overridingActor(), revision);
    this.deps.audit({ tool: "workflow_run_start_now", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId, group: run.group?.name ?? null, aheadRunIds: ahead, revision: run.revision, confirmed: true, ...(used ? permissionAudit(used) : {}) } });
    return { run: runForReader(run, readsHostPaths(this.tier)), ahead };
  }

  async workflowLeaseAcknowledgePlan(runId: string, leaseId: string, seen: string): Promise<DestroyPlan> {
    const run = await this.workflows.service.overridePreview(this.scope, runId, leaseId, await this.overridingActor());
    this.deps.audit({ tool: "workflow_lease_acknowledge", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId, leaseId, dryRun: true, confirmed: false } });
    const stood = run.stopped.find((lease) => lease.leaseId === leaseId);
    return {
      willDestroy: [stood
        ? { type: "session-input", id: leaseId, label: `${stood.hostLabel ?? "?"} / ${stood.sessionName}`, note: `a person typed here at ${stood.intervenedAt} and may still be using it; the run (step ${stood.nodeId}) would type into it again` }
        : { type: "session-input", id: leaseId, note: "nothing a person typed holds the run back in this session" }],
      reversible: false,
      retryWith: { runId, leaseId, seen, confirm: true },
    };
  }

  async workflowLeaseAcknowledge(runId: string, leaseId: string, seen: string): Promise<unknown> {
    const { run, acknowledged, used } = await this.workflows.service.acknowledgeLease(this.scope, runId, leaseId, await this.overridingActor(), new Date(seen));
    if (acknowledged) {
      const { nodeId, hostId, backend, sessionKey, intervenedAt } = acknowledged;
      this.deps.audit({ tool: "workflow_lease_acknowledge", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId, nodeId, hostId, backend, sessionKey, intervenedAt, confirmed: true, ...(used ? permissionAudit(used) : {}) } });
    }
    return { run: runForReader(run, readsHostPaths(this.tier)) };
  }

  async workflowNodeRunPlan(workflowId: string, asked: WorkflowNodeRunInput): Promise<DestroyPlan> {
    // Worked out as a trace is, and it asks nobody: the traces' budget.
    MCP_TRACE_METER.take(this.identity.keyId);
    const { hostId, definition, triggerWithheld } = await this.workflows.service.nodeRunPreview(this.scope, workflowId, await this.overridingActor(), nodeRunOf(asked), this.runReader);
    await assertNodeRunHost(this.deps.hosts, this.scope, hostId, definition);
    const { label } = await this.deps.hosts.getView(this.scope, hostId);
    this.deps.audit({ tool: "workflow_node_run", target: { type: "workflow", id: workflowId }, metadata: { nodeId: asked.nodeId, draft: asked.definition !== undefined, dryRun: true, confirmed: false } });
    return {
      willDestroy: [{ type: "ai-question", id: asked.nodeId, label, note: `the AI is really asked on this host (${hostId}), and it costs what the step costs in a run; no other step runs. The AI can read files on that host${triggerWithheld ? `. ${TRIGGER_WITHHELD}` : ""}` }],
      reversible: false,
      retryWith: { workflowId, ...asked, confirm: true },
    };
  }

  async workflowNodeRun(workflowId: string, asked: WorkflowNodeRunInput): Promise<unknown> {
    const { service, enabled } = this.workflows;
    if (!(await enabled())) throw Object.assign(new Error("Workflows are turned off on this server"), { code: "WORKFLOWS_DISABLED" });
    const { run, used, triggerWithheld } = await service.runNode(this.scope, workflowId, await this.overridingActor(), nodeRunOf(asked), this.runReader);
    // Which node and whether it was a draft, never a value, as the route records it.
    this.deps.audit({ tool: "workflow_node_run", target: { type: "workflow", id: workflowId }, metadata: { runId: run.id, nodeId: asked.nodeId, draft: asked.definition !== undefined, ...(asked.fromRunId ? { fromRunId: asked.fromRunId } : {}), confirmed: true, ...(used ? permissionAudit(used) : {}) } });
    return { run, ...(triggerWithheld ? { triggerWithheld: true, note: TRIGGER_WITHHELD } : {}) };
  }

  private get runReader(): { hostPaths: boolean; readKey: boolean } {
    return { hostPaths: readsHostPaths(this.tier), readKey: this.tier === "read" };
  }

  /** Trying an approval again asks the person again, so it stays open to a token. */
  async workflowStepRetry(runId: string, stepId: string, revision: number): Promise<unknown> {
    const result = await this.workflows.service.retryStep(this.scope, runId, stepId, await this.workflowActor(), revision);
    this.deps.audit({ tool: "workflow_step_retry", target: { type: "workflow-run", id: runId }, metadata: { workflowId: result.run.workflowId, stepId, nodeId: result.nodeId, outcome: result.outcome } });
    return runForReader(result, readsHostPaths(this.tier));
  }

  /** ⚠ SKIPPING AN APPROVAL IS DECIDING IT: one that timed out stops the run, and passing over it, over the group it is in, or over a step by a branch around one, lets the run on (`skipRefusal`). */
  async workflowStepSkip(runId: string, stepId: string, revision: number, branch?: string): Promise<unknown> {
    const { service } = this.workflows;
    const result = await this.heldToGate("workflow_step_skip", runId, { stepId }, async () => {
      const refused = await skipRefusal(service, this.scope, runId, { stepId, revision, branch }, () => this.identity.canApprove);
      if (refused) throw refused;
      return service.skipStep(this.scope, runId, stepId, await this.workflowActor(), revision, [], branch);
    });
    this.deps.audit({ tool: "workflow_step_skip", target: { type: "workflow-run", id: runId }, metadata: { workflowId: result.run.workflowId, stepId, nodeId: result.nodeId, ...(branch !== undefined ? { branch } : {}) } });
    return runForReader(result, readsHostPaths(this.tier));
  }

  /**
   * ⚠ THE EDIT IS TRIED ON THE RUN'S OWN COPY FIRST, read-only, and refused when it would
   * take out, change or route around an approval still ahead. An edit the engine itself
   * refuses (a stale revision, a step already started) goes on to it for its own answer.
   */
  async workflowRunEdit(runId: string, edit: WorkflowRunEditInput): Promise<unknown> {
    const { service } = this.workflows;
    const result = await this.heldToGate("workflow_run_edit", runId, { action: edit.action, nodeId: edit.nodeId }, async () => {
      await assertRunEditKeepsGate(service, this.scope, runId, edit);
      return service.editRun(this.scope, runId, await this.workflowActor(), edit);
    });
    // Ids and setting names only: a step's settings can hold a prompt.
    this.deps.audit({ tool: "workflow_run_edit", target: { type: "workflow-run", id: runId }, metadata: { workflowId: result.run.workflowId, action: edit.action, nodeId: edit.nodeId, fields: result.fields, revision: result.run.revision } });
    return runForReader(result, readsHostPaths(this.tier));
  }

  async workflowApprovals(): Promise<WorkflowApprovalBrief[]> {
    const approvals = await this.workflows.service.pendingApprovals(this.scope, await this.workflowActor());
    return this.tier === "read" ? approvals.map(approvalForReadKey) : approvals;
  }

  /**
   * An approval's answer, as the dashboard's buttons give it.
   *
   * ⚠ TWO RULES, AND THEY LIVE IN TWO PLACES ON PURPOSE. Whether this key may approve at all is
   * the key's (`canApprove`, which only a fleet administrator grants), so it is checked here,
   * where the identity is. Whether it started this run needs the run, so the service checks it
   * (APPROVAL_STARTED_BY_THIS_KEY) for every caller that names a key. Everything else — the
   * owner-or-administrator rule, an option the approval has, an approval still open — is the
   * same service call the page makes.
   */
  async workflowApprovalDecide(stepId: string, option: string): Promise<WorkflowDecisionResult> {
    this.assertTier("operate", "decide an approval");
    if (!this.identity.canApprove) {
      this.deps.audit({ tool: "workflow_approval_decide", target: { type: "workflow-step", id: stepId }, metadata: { option, refused: "APPROVAL_KEY_NOT_ALLOWED" } });
      throw approvalKeyNotAllowed();
    }
    let decided: WorkflowDecisionResult;
    try {
      decided = await this.workflows.service.decide(this.scope, stepId, await this.workflowActor(), option);
    } catch (error) {
      if (error instanceof AppException && error.code === "APPROVAL_STARTED_BY_THIS_KEY") {
        this.deps.audit({ tool: "workflow_approval_decide", target: { type: "workflow-step", id: stepId }, metadata: { option, refused: error.code } });
      }
      throw error;
    }
    this.deps.audit({ tool: "workflow_approval_decide", target: { type: "workflow-run", id: decided.runId }, metadata: { stepId, option } });
    return decided;
  }

  async aiPrograms(hostId?: string): Promise<unknown> {
    const { programs, installs } = this.workflows;
    const hosts = hostId ? [await this.deps.hosts.get(this.scope, hostId)] : await this.deps.hosts.list(this.scope);
    return {
      programs: await programs.catalog(this.scope),
      // The organization's own definitions as saved, as `GET /ai-programs` gives every member.
      defined: (await programs.list(this.scope)).map((row) => row.spec),
      hosts: hosts.map((host) => ({
        hostId: host.id,
        label: host.label,
        // Null is "this agent has not said", not "nothing installed".
        installed: host.aiPrograms ? host.aiPrograms.programs : null,
        checkedAt: host.aiPrograms ? host.aiPrograms.checkedAt : null,
      })),
      ...(installs ? { managed: (await installs.list(this.scope)).installs.map(({ programId, version, checkedBy, hosts: on }) => ({
        programId, version, checkedBy,
        hosts: on.filter((host) => hostId === undefined || host.hostId === hostId.toLowerCase()).map((host) => ({ hostId: host.hostId, state: host.state, code: host.code, version: host.version })),
      })) } : {}),
    };
  }

  // ---------------------------------------------------------------- behind an extra permission: AI CLIs of hosts

  /** ⚠ THE PERMISSION FIRST, by the same check as REST: a credential without it learns nothing of what it asked about. */
  private async permitted(permission: KeyPermission, refusal: PermissionRefusal): Promise<HeldPermission> {
    if (!this.deps.allowed) throw new AppException(refusal.code, refusal.message, refusal.status);
    // The tier the permission needs is part of it (`tierAllows`).
    return this.deps.allowed(permission, refusal);
  }

  get credentials(): PdmuxCredentialGateway {
    return withPublicToolErrors(new ApiCredentialTools({
      scope: this.scope,
      credentials: this.deps.credentials ?? null,
      hosts: this.deps.hosts,
      granter: () => this.granter(),
      permitted: (permission, refusal) => this.permitted(permission, refusal),
      audit: this.deps.audit,
    }));
  }

  /** Wrapped like `hostSetup`. */
  get records(): PdmuxRecordGateway {
    return withPublicToolErrors(new ApiRecordTools(this.identity, {
      tier: this.tier,
      workflows: () => this.workflows,
      admin: () => this.admin,
      pictures: this.deps.pictures ?? null,
      typable: (scope, hostId, target) => this.dispatcher.assertTypable(scope, hostId, target),
      budget: this.deps.budget,
      listed: (scope, hostId, target) => this.listedSession(hostId, target, scope),
      audit: this.deps.audit,
    }));
  }

  /** Wrapped like `hostSetup`. */
  get conversations(): PdmuxConversationGateway {
    return withPublicToolErrors(new ApiConversationTools(this.identity, {
      tools: this.deps.conversations ?? null,
      permitted: (permission, refusal) => this.permitted(permission, refusal),
      nameOf: async (userId) => (await this.deps.notes?.nameOf(userId)) ?? null,
      audit: this.deps.audit,
    }));
  }

  /** The service the REST route calls, with the session this credential stands for. */
  get people(): PdmuxPeopleGateway {
    return withPublicToolErrors<PdmuxPeopleGateway>({
      approveSignUp: async (input) => {
        const { people } = this.deps;
        if (!people) throw new AppException("PEOPLE_UNAVAILABLE", "The desktop app has no sign-ups to approve", 404);
        return people.approveSignUp(keySession(this.identity, null), this.deps.clientAddress ?? null, input).catch(plainFailure("user_approve"));
      },
    });
  }

  /** `organizations_list`, `organization_invite` and the `team_*` tools, wrapped the same way. */
  get teams(): PdmuxTeamGateway {
    const tools = new ApiTeamTools(this.identity, {
      teams: this.deps.teams ?? null,
      invitations: this.deps.invitations ?? null,
      clientAddress: this.deps.clientAddress ?? null,
      audit: this.deps.audit,
    });
    return {
      organizations: () => tools.organizations().catch(plainFailure("organizations_list")),
      createPlan: (name) => tools.createPlan(name).catch(plainFailure("team_create")),
      create: (name) => tools.create(name).catch(plainFailure("team_create")),
      invitePlan: (email) => tools.invitePlan(email).catch(plainFailure("organization_invite")),
      invite: (email) => tools.invite(email).catch(plainFailure("organization_invite")),
      membersPlan: (input) => tools.membersPlan(input).catch(plainFailure("team_members_change")),
      membersChange: (input) => tools.membersChange(input).catch(plainFailure("team_members_change")),
    };
  }

  /** `secret_request` and `secret_request_status`, wrapped the same way. */
  get secretRequests(): PdmuxSecretRequestGateway {
    return withPublicToolErrors(new ApiSecretRequestTools(this.identity, { requests: this.deps.secretRequests ?? null, origin: this.deps.origin, audit: this.deps.audit }));
  }

  /** The `share_*` tools, wrapped the same way. */
  get shares(): PdmuxShareGateway {
    return withPublicToolErrors(new ApiShareTools(this.identity, {
      shares: this.deps.shares ?? null,
      nameOf: async (userId) => (await this.deps.notes?.nameOf(userId)) ?? null,
      audit: this.deps.audit,
    }));
  }

  private async managedClis(): Promise<{ installs: FleetAiHostTools["installs"]; used: HeldPermission }> {
    const used = await this.permitted("hosts:ai-cli", AI_CLI_NEEDS_PERSON);
    if (!this.deps.aiHosts) throw new AppException("AI_CLI_UNAVAILABLE", "The desktop app does not install AI programs on hosts", 404);
    return { installs: this.deps.aiHosts.installs, used };
  }

  async aiCliInstallPreview({ programId, ...asked }: AiCliInstallInput): Promise<unknown> {
    const { installs } = await this.managedClis();
    return installs.preview(this.scope, programId, asked, this.identity.userId);
  }

  async aiCliInstallSetPlan({ programId, ...asked }: AiCliInstallInput): Promise<DestroyPlan> {
    const { installs } = await this.managedClis();
    const wanted = await installs.preview(this.scope, programId, asked, this.identity.userId);
    const { now, on } = await this.cliNow(installs, programId);
    const stays = new Set(wanted.hosts.map(({ hostId }) => hostId));
    this.deps.audit({ tool: "ai_cli_install_set", target: { type: "ai-cli", id: programId }, metadata: { before: now?.version ?? null, after: wanted.version, dryRun: true, confirmed: false } });
    return {
      willDestroy: [
        { type: "ai-cli-setting", label: programId, note: now ? `set to ${now.version} for ${JSON.stringify(now.targets)}; these targets are replaced` : "not set yet" },
        ...wanted.hosts.map(({ hostId, label }) => ({ type: "ai-cli", id: hostId, label, note: `${programId}: ${on.get(hostId)?.version ?? "none from pdmux"} -> ${wanted.version}` })),
        ...[...on.values()].filter(({ hostId }) => !stays.has(hostId)).map(({ hostId, label, version }) => ({ type: "ai-cli", id: hostId, label, note: `${programId}: ${version ?? "none yet"} -> removed` })),
        ...asked.targets.flatMap((target) => ("tag" in target ? [{ type: "tag", label: target.tag, note: `${programId}: hosts that get this tag later receive it too, also after the key's permission has ended` }] : [])),
      ],
      reversible: true,
      retryWith: { programId, ...asked, confirm: true },
    };
  }

  async aiCliInstallSet({ programId, ...asked }: AiCliInstallInput): Promise<unknown> {
    const { installs, used } = await this.managedClis();
    const { before, install } = await installs.set(this.scope, programId, asked, this.identity.userId);
    this.deps.audit({ tool: "ai_cli_install_set", target: { type: "ai-cli", id: install.programId, label: install.programId }, metadata: { before, after: install.version, checkedBy: install.checkedBy, revision: install.revision, targets: install.targets, hosts: install.hosts.map(({ hostId }) => hostId), confirmed: true, ...permissionAudit(used) } });
    return install;
  }

  async aiCliInstallRemovePlan(programId: string): Promise<DestroyPlan> {
    const { installs } = await this.managedClis();
    const { now, on } = await this.cliNow(installs, programId);
    if (!now) throw new AppException("AI_CLI_NOT_SET", "No version of this program is set", 404);
    this.deps.audit({ tool: "ai_cli_install_remove", target: { type: "ai-cli", id: programId }, metadata: { before: now.version, dryRun: true, confirmed: false } });
    return {
      willDestroy: [
        { type: "ai-cli-setting", label: programId, note: `${now.version} for ${JSON.stringify(now.targets)}` },
        ...[...on.values()].map(({ hostId, label, version }) => ({ type: "ai-cli", id: hostId, label, note: `${programId}: ${version ?? "none yet"} -> removed` })),
      ],
      reversible: true,
      retryWith: { programId, confirm: true },
    };
  }

  async aiCliInstallRemove(asked: string): Promise<unknown> {
    const { installs, used } = await this.managedClis();
    const { programId, before, hosts } = await installs.remove(this.scope, asked);
    this.deps.audit({ tool: "ai_cli_install_remove", target: { type: "ai-cli", id: programId, label: programId }, metadata: { before, after: null, hosts, confirmed: true, ...permissionAudit(used) } });
    return { programId };
  }

  async aiCliInstallApplyPlan(programId: string, hostId?: string): Promise<DestroyPlan> {
    const { installs } = await this.managedClis();
    const { now, on } = await this.cliNow(installs, programId);
    const asked = [...on.values()].filter((host) => hostId === undefined || host.hostId === hostId.toLowerCase());
    if (hostId !== undefined && asked.length === 0) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    if (!now && asked.length === 0) throw new AppException("AI_CLI_NOT_SET", "No version of this program is set", 404);
    this.deps.audit({ tool: "ai_cli_install_apply", target: { type: "ai-cli", id: programId }, metadata: { hosts: asked.map((host) => host.hostId), dryRun: true, confirmed: false } });
    return {
      willDestroy: asked.map((host) => ({ type: "ai-cli", id: host.hostId, label: host.label, note: `${programId}: sent ${now ? now.version : "the removal"} once more (now ${host.version ?? "none"}, ${host.state}${host.code ? `, ${host.code}` : ""})` })),
      reversible: true,
      retryWith: { programId, ...(hostId === undefined ? {} : { hostId }), confirm: true },
    };
  }

  async aiCliInstallApply(programId: string, hostId?: string): Promise<unknown> {
    const { installs, used } = await this.managedClis();
    const result = await installs.apply(this.scope, programId, hostId);
    this.deps.audit({ tool: "ai_cli_install_apply", target: { type: "ai-cli", id: result.programId, label: result.programId }, metadata: { hosts: result.hosts.map((host) => host.hostId), confirmed: true, ...permissionAudit(used) } });
    return result;
  }

  /** What is set for a program, and every host it stands on, those that only have it to remove included. */
  private async cliNow(installs: FleetAiHostTools["installs"], programId: string) {
    const list = await installs.list(this.scope);
    const now = list.installs.find((install) => install.programId === programId);
    const hosts = now?.hosts ?? list.removing.find((entry) => entry.programId === programId)?.hosts ?? [];
    return { now, on: new Map(hosts.map((host) => [host.hostId, host])) };
  }

  // ---------------------------------------------------------------- behind an extra permission: AI sign-ins

  private async signInsOfKey(): Promise<{ aiHosts: FleetAiHostTools; by: SignInCaller; used: HeldPermission }> {
    const used = await this.permitted("hosts:ai-sign-in", SIGN_IN_NEEDS_PERSON);
    if (!this.deps.aiHosts) throw new AppException("CREDENTIALS_UNAVAILABLE", "The desktop app has no host credentials", 404);
    const { userId, keyId, keyName } = this.identity;
    return { aiHosts: this.deps.aiHosts, used, by: { userId, key: { id: keyId, name: keyName, used } } };
  }

  async aiSignInStartPlan({ hostId, program }: AiSignInInput): Promise<DestroyPlan> {
    const { aiHosts, by } = await this.signInsOfKey();
    const plan = await aiHosts.signIns.plan(this.scope, hostId, program, by);
    const signedIn = aiHosts.readiness.lastSaid(plan.hostId, program);
    const account = "the account of whoever enters the code, and that account sees the work done there afterwards";
    const note = signedIn === null
      ? `pdmux does not know whether ${program} is signed in there. If it is, its account would change to ${account}`
      : signedIn
        ? `${program} is already signed in there: its account would change to ${account}`
        : `${program} was not signed in there when it was last asked: it would be signed in to ${account}`;
    this.deps.audit({ tool: "host_ai_sign_in_start", target: { type: "host", id: plan.hostId, label: plan.label }, metadata: { program, dryRun: true, confirmed: false } });
    return {
      willDestroy: [
        { type: "ai-account", id: plan.hostId, label: plan.label, note },
        ...(plan.replaces === null ? [] : [{ type: "sign-in", id: plan.replaces, note: "this key's own sign-in under way there is given up" }]),
      ],
      // Only the owner of the account it had can sign the host in to it again.
      reversible: false,
      retryWith: { hostId, program, confirm: true },
    };
  }

  /** ⚠ THE CODE IS IN THE ANSWER ALONE: the audit rows of these three have the sign-in's id and how it stands. */
  async aiSignInStart({ hostId, program }: AiSignInInput): Promise<SignInView> {
    const { aiHosts, by, used } = await this.signInsOfKey();
    const view = await aiHosts.signIns.start(this.scope, hostId, program, by);
    this.deps.audit({ tool: "host_ai_sign_in_start", target: { type: "host", id: view.hostId }, metadata: { program, signInId: view.id, confirmed: true, ...permissionAudit(used) } });
    return view;
  }

  async aiSignInGet(hostId: string, signInId: string): Promise<SignInView> {
    const { aiHosts, by } = await this.signInsOfKey();
    // ⚠ THE HOST FIRST: what the sign-ins say of a host is only for whoever has it in their scope.
    const host = await this.deps.hosts.get(this.scope, hostId);
    return aiHosts.signIns.get(this.scope, host.id, signInId, by);
  }

  async aiSignInCancel(hostId: string, signInId: string): Promise<SignInView> {
    const { aiHosts, by, used } = await this.signInsOfKey();
    const host = await this.deps.hosts.get(this.scope, hostId);
    const view = aiHosts.signIns.cancel(this.scope, host.id, signInId, by);
    this.deps.audit({ tool: "host_ai_sign_in_cancel", target: { type: "host", id: host.id, label: host.label }, metadata: { program: view.program, signInId: view.id, state: view.state, ...permissionAudit(used) } });
    return view;
  }

  async ais(): Promise<unknown> {
    const { ais } = this.workflows;
    if (!ais) throw new AppException("WORKFLOWS_UNAVAILABLE", "This server does not manage the AIs of workflows", 503);
    return { ais: await ais.list(this.scope) };
  }

  /** ⚠ NAME AND ORIGIN ONLY. A connection's headers are its secrets, and they stay on the server. */
  async httpConnections(): Promise<{ name: string; origin: string; kind: string }[]> {
    const rows = await this.workflows.connections.list(this.scope);
    return rows.map((row) => ({ name: row.name, origin: row.origin, kind: row.kind }));
  }

  // ---------------------------------------------------------------- settings

  private get admin(): FleetAdminTools {
    if (!this.deps.admin) throw Object.assign(new Error("Settings cannot be changed from this server's MCP endpoint"), { code: "ADMIN_TOOLS_UNAVAILABLE" });
    return this.deps.admin;
  }

  /**
   * ⚠ THE ADMIN TIER IS NOT ENOUGH FOR WHAT THE WHOLE SERVER SHARES. A personal fleet's owner
   * holds the admin tier for their own machines; the application's switches and its
   * notification targets are every fleet's, and their routes answer ADMIN_REQUIRED to anyone
   * who is not a server administrator. So does this.
   */
  private async assertServerAdmin(what: string): Promise<void> {
    this.assertTier("admin", what);
    if (!(await this.admin.isServerAdmin(this.identity.userId))) {
      throw new AppException("ADMIN_REQUIRED", `Only a server administrator can ${what}`, 403);
    }
  }

  private get flagStore(): Pick<SettingsService, "flags" | "setMany"> {
    const store = this.admin.flags;
    if (!store) throw Object.assign(new Error("This server has no settings store"), { code: "ADMIN_TOOLS_UNAVAILABLE" });
    return store;
  }

  /** As `GET /account/capabilities` shows them to anyone signed in: read with the admin tier alone. */
  async appFlags(): Promise<AppFlagsReport> {
    this.assertTier("admin", "read the application's switches");
    return flagsReport(await this.flagStore.flags());
  }

  async appFlagsSet(update: Record<string, boolean>): Promise<AppFlagsReport> {
    await this.assertServerAdmin("change the application's switches");
    const names = Object.keys(update);
    if (names.length === 0) throw new AppException("VALIDATION_ERROR", "Name at least one switch", 400);
    const locked = names.filter((name) => Object.hasOwn(LOCKED_FLAGS, name));
    if (locked.length > 0) {
      this.deps.audit({ tool: "app_flags_set", target: { type: "app-settings", id: "flags" }, metadata: { flags: update, refused: "MCP_FLAG_LOCKED" } });
      throw new AppException("MCP_FLAG_LOCKED", `${locked.join(", ")}: ${locked.map((name) => LOCKED_FLAGS[name]).join(" ")}`, 403, { locked });
    }
    const unknown = names.filter((name) => !(KEY_FLAGS as readonly string[]).includes(name));
    if (unknown.length > 0) {
      throw new AppException("APP_FLAG_UNKNOWN", `Not a switch this tool changes: ${unknown.join(", ")}. Authentication settings and team sharing stay with a person on the admin Settings page.`, 400, {
        unknown,
        settable: settableFlags(),
      });
    }
    const saved = await this.flagStore.setMany(flagUpdate(update));
    this.deps.audit({ tool: "app_flags_set", target: { type: "app-settings", id: "flags" }, metadata: { flags: update } });
    return flagsReport(saved);
  }

  private get serverDrain(): Pick<WorkflowDrain, "view" | "turn"> {
    const drain = this.workflows.drain;
    if (!drain) throw Object.assign(new Error("This server has no drain"), { code: "ADMIN_TOOLS_UNAVAILABLE" });
    return drain;
  }

  /** ⚠ ALSO THE READ IS A SERVER ADMINISTRATOR'S: its counts are of every fleet's runs, as on `GET /workflows/drain`. */
  async workflowDrain(): Promise<ServerDrain> {
    await this.assertServerAdmin("read the server's drain");
    return this.serverDrain.view();
  }

  async workflowDrainSet(draining: boolean): Promise<ServerDrain & { changed: boolean }> {
    await this.assertServerAdmin("drain the server");
    const { changed, drain } = await this.serverDrain.turn(draining, (await this.workflowActor()).name, (counts) =>
      this.deps.audit({ tool: "workflow_drain_set", target: { type: "app-settings", id: "workflow-drain" }, metadata: { draining, ...counts } }));
    return { ...drain, changed };
  }

  private get pictureStore(): Pick<IdentityIconsService, "list" | "put" | "remove"> {
    if (!this.deps.identityIcons) throw Object.assign(new Error("This server's MCP endpoint cannot change icons"), { code: "ADMIN_TOOLS_UNAVAILABLE" });
    return this.deps.identityIcons;
  }

  /** As `GET /identity-icons`: anyone signed in reads it. */
  async identityIcons(): Promise<{ replaceable: string[]; icons: IdentityIconBrief[] }> {
    return { replaceable: [...REPLACEABLE_ICON_KEYS], icons: await this.pictureStore.list() };
  }

  async identityIconSet(key: string, theme: IdentityIconTheme, image: string): Promise<IdentityIconBrief> {
    await this.assertServerAdmin("replace an icon");
    const saved = await this.pictureStore.put(key, theme, image);
    this.iconAudit("identity_icon_set", saved.key, saved.theme);
    return saved;
  }

  async identityIconReset(key: string, theme?: IdentityIconTheme): Promise<{ key: string; removed: IdentityIconTheme[] }> {
    await this.assertServerAdmin("put an icon back");
    const removed: IdentityIconTheme[] = [];
    // The dark picture first: the general one stays until its companion is gone.
    for (const one of theme ? [theme] : (["dark", "light"] as const)) {
      if (!(await this.pictureStore.remove(key, one))) continue;
      removed.push(one);
      this.iconAudit("identity_icon_reset", key, one);
    }
    return { key, removed };
  }

  /** Which icon and theme, never the picture. */
  private iconAudit(tool: string, key: string, theme: IdentityIconTheme): void {
    this.deps.audit({ tool, target: { type: "app-settings", id: "identity-icons", label: key }, metadata: { key, theme } });
  }

  /** A tool sends no header value. The key is named all the same, so that whatever it wrote would be its own. */
  private get connectionCaller(): ConnectionCaller {
    return { apiKey: { keyId: this.identity.keyId, tier: "admin" } };
  }

  async httpConnectionCreate(input: HttpConnectionCreateInput): Promise<HttpConnectionBrief> {
    this.assertTier("admin", "define an HTTP connection");
    // No headers: their values are secrets, and a person adds them on the settings screen.
    const body = {
      name: input.name,
      baseUrl: input.baseUrl,
      methods: input.methods,
      internal: input.internal ?? false,
      headers: [],
      kind: input.kind ?? "http",
      deployment: input.deployment ?? null,
      siteUrl: input.siteUrl ?? null,
    };
    const view = await this.admin.connections.create(this.scope, dto(HttpConnectionDto, body), this.connectionCaller);
    this.deps.audit({ tool: "http_connection_create", target: { type: "http-connection", id: view.id, label: view.name }, metadata: connectionAudit(view) });
    return connectionBrief(view);
  }

  /**
   * ⚠ HEADERS BY NAME. The service keeps a saved header's value when an edit names the header
   * without one, and refuses a name it has no value for (CONNECTION_HEADER_VALUE_REQUIRED): a new
   * one, or any of them at another address.
   * Sending every kept name without a value is therefore all this needs: a name left out is
   * dropped with its value, and a new name waits for a person to give it one.
   */
  async httpConnectionUpdate(name: string, input: HttpConnectionUpdateInput): Promise<HttpConnectionBrief> {
    this.assertTier("admin", "change an HTTP connection");
    const current = await this.connectionNamed(name);
    const kept = input.headerNames ?? current.headerNames;
    const body = {
      name: current.name,
      baseUrl: input.baseUrl ?? current.baseUrl,
      methods: input.methods ?? current.methods,
      internal: input.internal ?? current.internal,
      headers: kept.map((header) => ({ name: header })),
      kind: input.kind ?? current.kind,
      // A connection that stops being Jira drops its Jira settings rather than being refused for them.
      deployment: input.deployment !== undefined ? input.deployment : (input.kind ?? current.kind) === "jira" ? current.deployment : null,
      siteUrl: input.siteUrl !== undefined ? input.siteUrl : (input.kind ?? current.kind) === "jira" ? current.siteUrl : null,
    };
    const view = await this.admin.connections.update(this.scope, current.id, dto(HttpConnectionDto, body), this.connectionCaller);
    this.deps.audit({ tool: "http_connection_update", target: { type: "http-connection", id: view.id, label: view.name }, metadata: connectionAudit(view) });
    return connectionBrief(view);
  }

  async httpConnectionDeletePlan(name: string): Promise<DestroyPlan> {
    this.assertTier("admin", "delete an HTTP connection");
    const current = await this.connectionNamed(name);
    this.deps.audit({ tool: "http_connection_delete", target: { type: "http-connection", id: current.id, label: current.name }, metadata: { dryRun: true, confirmed: false } });
    return {
      willDestroy: [
        { type: "http-connection", id: current.id, label: current.name },
        ...(current.headerNames.length > 0
          ? [{ type: "saved-header-value", count: current.headerNames.length, note: "only a person can set them again" }]
          : []),
        { type: "workflow-step-reference", note: "an http.request step that names it fails until a connection by that name is defined again" },
      ],
      reversible: false,
      retryWith: { name: current.name, confirm: true },
    };
  }

  async httpConnectionDelete(name: string): Promise<{ id: string; name: string }> {
    this.assertTier("admin", "delete an HTTP connection");
    const current = await this.connectionNamed(name);
    const removed = await this.admin.connections.remove(this.scope, current.id);
    this.deps.audit({ tool: "http_connection_delete", target: { type: "http-connection", id: removed.id, label: removed.name }, metadata: { dryRun: false, confirmed: true } });
    return removed;
  }

  /** By name, as http_connections_list shows them and workflows call them; scoped by the service. */
  private async connectionNamed(name: string): Promise<HttpConnectionView> {
    const found = (await this.admin.connections.list(this.scope)).find((row) => row.name === name);
    if (!found) throw new AppException("CONNECTION_NOT_FOUND", "Connection not found", 404);
    return found;
  }

  private async notifier(what: string): Promise<FleetNotifyTools> {
    await this.assertServerAdmin(what);
    const notify = this.admin.notify;
    if (!notify) throw Object.assign(new Error("This server has no notifier"), { code: "NOTIFY_UNAVAILABLE" });
    return notify;
  }

  async notifyTargets(): Promise<{ targets: NotifyTargetBrief[]; channels: NotifyChannelBrief[] }> {
    const notify = await this.notifier("read notification targets");
    return { targets: (await notify.service.listTargets()).map(targetBrief), channels: notify.channels.map((channel) => ({ type: channel.type, fields: channel.fields.map((field) => ({ ...field })) })) };
  }

  async notifyTargetCreate(input: NotifyTargetInput): Promise<NotifyTargetBrief> {
    const notify = await this.notifier("add a notification target");
    assertNoSecret(input.settings, notify.channels);
    const created = await notify.service.createTarget(targetInput(input), this.identity.userId);
    this.deps.audit({ tool: "notify_targets_create", target: { type: "notify-target", id: created.id, label: created.name }, metadata: { channel: created.channel, settings: Object.keys(input.settings ?? {}) } });
    return targetBrief(created);
  }

  async notifyTargetUpdate(targetId: string, input: NotifyTargetInput): Promise<NotifyTargetBrief> {
    const notify = await this.notifier("change a notification target");
    assertNoSecret(input.settings, notify.channels);
    const updated = await notify.service.updateTarget(targetId, targetInput(input), this.identity.userId);
    this.deps.audit({ tool: "notify_targets_update", target: { type: "notify-target", id: updated.id, label: updated.name }, metadata: { fields: Object.keys(input), settings: Object.keys(input.settings ?? {}) } });
    return targetBrief(updated);
  }

  async notifyTargetDeletePlan(targetId: string): Promise<DestroyPlan> {
    const notify = await this.notifier("remove a notification target");
    const target = (await notify.service.listTargets()).find((row) => row.id === targetId);
    if (!target) throw new AppException("TARGET_NOT_FOUND", "Notification target not found", 404);
    const rules = (await notify.service.listRules()).filter((rule) => rule.targetId === targetId);
    this.deps.audit({ tool: "notify_targets_delete", target: { type: "notify-target", id: target.id, label: target.name }, metadata: { dryRun: true, confirmed: false } });
    const stored = Object.values(target.secrets).filter(Boolean).length;
    return {
      willDestroy: [
        { type: "notify-target", id: target.id, label: target.name },
        ...(rules.length > 0 ? [{ type: "notify-rule", count: rules.length, note: rules.map((rule) => rule.event).slice(0, 20).join(", ") }] : []),
        ...(stored > 0 ? [{ type: "stored-secret", count: stored, note: "only a person can set them again" }] : []),
      ],
      reversible: false,
      retryWith: { targetId, confirm: true },
    };
  }

  async notifyTargetDelete(targetId: string): Promise<{ id: string }> {
    const notify = await this.notifier("remove a notification target");
    await notify.service.deleteTarget(targetId, this.identity.userId);
    this.deps.audit({ tool: "notify_targets_delete", target: { type: "notify-target", id: targetId }, metadata: { dryRun: false, confirmed: true } });
    return { id: targetId };
  }

  async notifyRules(): Promise<NotifyRuleBrief[]> {
    const notify = await this.notifier("read notification rules");
    return notify.service.listRules();
  }

  async notifyRuleCreate(input: NotifyRuleInput): Promise<NotifyRuleBrief> {
    const notify = await this.notifier("add a notification rule");
    const rule = await notify.service.createRule(input, this.identity.userId);
    this.deps.audit({ tool: "notify_rules_create", target: { type: "notify-rule", id: rule.id, label: rule.event }, metadata: { targetId: rule.targetId, minSeverity: rule.minSeverity } });
    return rule;
  }

  async notifyRuleUpdate(ruleId: string, input: NotifyRuleInput): Promise<NotifyRuleBrief> {
    const notify = await this.notifier("change a notification rule");
    const rule = await notify.service.updateRule(ruleId, input, this.identity.userId);
    this.deps.audit({ tool: "notify_rules_update", target: { type: "notify-rule", id: rule.id, label: rule.event }, metadata: { fields: Object.keys(input) } });
    return rule;
  }

  async notifyRuleDelete(ruleId: string): Promise<{ id: string }> {
    const notify = await this.notifier("remove a notification rule");
    await notify.service.deleteRule(ruleId, this.identity.userId);
    this.deps.audit({ tool: "notify_rules_delete", target: { type: "notify-rule", id: ruleId } });
    return { id: ruleId };
  }

  // ---------------------------------------------------------------- server administration

  /** The routes' services, for an admin key whose person is a server administrator now. */
  private async serverAdmin(what: string): Promise<FleetServerAdminTools> {
    await this.assertServerAdmin(what);
    if (!this.deps.serverAdmin) throw Object.assign(new Error("This server's MCP endpoint has no administration tools"), { code: "ADMIN_TOOLS_UNAVAILABLE" });
    return this.deps.serverAdmin;
  }

  async adminUsers(query: AdminUsersQuery): ReturnType<PdmuxFleetGateway["adminUsers"]> {
    return listUsers(await this.serverAdmin("list the users"), query);
  }

  async adminSessions(query: AdminSessionsQuery): ReturnType<PdmuxFleetGateway["adminSessions"]> {
    return listSessions(await this.serverAdmin("list who is signed in"), query);
  }

  async auditLogs(query: AuditLogsQuery): ReturnType<PdmuxFleetGateway["auditLogs"]> {
    const tools = await this.serverAdmin("read the audit log");
    return listAuditLogs(tools, query, Boolean(await this.deps.holds?.("hosts:credentials")));
  }

  async auditActions(): Promise<string[]> {
    return (await this.serverAdmin("read the audit log")).audit.actions();
  }

  async agentAuthFailures(): ReturnType<PdmuxFleetGateway["agentAuthFailures"]> {
    return listAgentAuthFailures(await this.serverAdmin("read refused agent connections"));
  }

  async siteSettings(): ReturnType<PdmuxFleetGateway["siteSettings"]> {
    return readSiteSettings(await this.serverAdmin("read the site settings"));
  }

  async siteSettingsSet(settings: Record<string, string>): ReturnType<PdmuxFleetGateway["siteSettingsSet"]> {
    const tools = await this.serverAdmin("change the site settings");
    const keys = await changeSiteSettings(tools, settings);
    this.deps.audit({ tool: "site_settings_set", target: { type: "site-settings", id: "site", label: "Site settings" }, metadata: { keys } });
    return readSiteSettings(tools);
  }

  async notifierConfig(): ReturnType<PdmuxFleetGateway["notifierConfig"]> {
    return readNotifierConfig(await this.serverAdmin("read the notification settings"));
  }

  async notifierConfigSet(change: NotifierConfigChange): ReturnType<PdmuxFleetGateway["notifierConfigSet"]> {
    const { config, fields } = await changeNotifierConfig(await this.serverAdmin("change the notification settings"), change);
    this.deps.audit({ tool: "notifier_config_set", target: { type: "notifier-config", id: "operators", label: "Operator notifications" }, metadata: { changed: fields } });
    return config;
  }

  async notifierTest(): ReturnType<PdmuxFleetGateway["notifierTest"]> {
    const result = await sendNotifierTest(await this.serverAdmin("send a test notification"));
    const channels = result.channels.filter((channel) => !channel.skipped).map((channel) => channel.channel);
    this.deps.audit({ tool: "notifier_test", target: { type: "notifier-config", id: "operators", label: "Operator notifications" }, metadata: { ok: result.ok, channels } });
    return result;
  }

  async notifierDeliveries(query: NotifierDeliveriesQuery): ReturnType<PdmuxFleetGateway["notifierDeliveries"]> {
    return listDeliveries(await this.serverAdmin("read the notification deliveries"), query);
  }

  async notifyTargetTest(targetId: string): Promise<{ ok: boolean; error?: string }> {
    const result = await testNotifyTarget(await this.serverAdmin("test a notification target"), targetId);
    this.deps.audit({ tool: "notify_targets_test", target: { type: "notify-target", id: targetId }, metadata: { ok: result.ok } });
    return result;
  }

  async authConfig(): ReturnType<PdmuxFleetGateway["authConfig"]> {
    return readAuthConfig(await this.serverAdmin("read the sign-in configuration"));
  }

  private offer(
    hostId: string,
    hostLabel: string,
    minted: { code: string; expiresAt: string; expiresInSec: number },
  ): FleetEnrollmentOffer {
    return {
      hostId,
      hostLabel,
      code: minted.code,
      expiresAt: minted.expiresAt,
      expiresInSec: minted.expiresInSec,
      installCommand: `curl -fsSL ${this.deps.origin}/install.sh | sh -s -- --code ${minted.code}`,
      runOn: {
        where: "the target machine — not the machine you are running on",
        who: "you, from your own shell. pdmux holds no ssh credentials and never connects to a host.",
        ask: "If you cannot already reach that machine, ask the user for the ssh destination, how to authenticate, and whether they want a system install (root) or --user. Do not store what they tell you.",
        safer:
          "Pass the code as PDMUX_CODE in the environment rather than --code: the installer reads it and unsets it, so it never reaches the agent's own environment. It is still visible in `ps` on the remote for the life of the ssh command — the code is single-use and 15 minutes old, which is the mitigation.",
        ifNoRoute:
          "A machine with no route out takes a long-lived agent token instead. That is a dashboard action — see docs/OPERATIONS.md §2-4.",
      },
      verifyWith: {
        tool: "host_detail",
        args: { hostId },
        expect: "online: true",
        withinSec: 30,
      },
    };
  }
}

/** A session as the controller's requests name it. */
function controlOf(target: { backend: "native" | "tmux"; sessionKey: string }): { backend: "native"; sessionId: string } | { backend: "tmux"; tmuxId: string } {
  return target.backend === "native" ? { backend: "native", sessionId: target.sessionKey } : { backend: "tmux", tmuxId: target.sessionKey };
}

/** What a person loses with the session, in a line: what runs in it, its windows and who looks at it now. */
function runningIn(session: MuxSession): string {
  const program = session.activity?.profile ?? session.activity?.program ?? session.foregroundProgram;
  return [
    ...(program ? [`running ${program}${session.activity ? ` (${session.activity.state})` : ""}`] : []),
    `${session.windows} window(s)`,
    `${session.attached} screen(s) attached`,
  ].join(", ");
}

function sessionTarget(ref: SessionRef): { backend: "native" | "tmux"; sessionKey: string } {
  const sessionKey = ref.backend === "native" ? ref.sessionId : ref.tmuxId;
  if (!sessionKey) {
    throw new AppException("VALIDATION_FAILED", ref.backend === "native" ? "A native session is named by sessionId" : "A tmux session is named by tmuxId, such as $3", 400);
  }
  return { backend: ref.backend, sessionKey: sessionKeyFrom(ref.backend, sessionKey) };
}

function outcomeOf(row: SessionDispatch): DispatchOutcome {
  return {
    dispatchId: row.id,
    status: row.status,
    code: row.code,
    message: row.message,
    activity: row.activity ? activityBrief(row.activity) : null,
    ...(row.action === "screen" && row.lines ? { lines: row.lines } : {}),
  };
}

function automationDefaultsOf(settings: FleetSettings): AutomationDefaults {
  return { automatedInput: settings.automatedInputDefault, wakeOnNotes: settings.wakeOnNotesDefault };
}

/** The application's switches only; PodoKit's authentication settings are not reported or set here. */
function flagsReport(all: Readonly<Record<string, boolean>>): AppFlagsReport {
  const flags = Object.fromEntries(
    KEY_FLAGS.map((name) => [name, typeof all[name] === "boolean" ? all[name] : APP_FLAG_DEFAULTS[name]]),
  );
  return { flags, settable: settableFlags(), locked: Object.entries(LOCKED_FLAGS).map(([name, why]) => ({ name, why })) };
}

function connectionBrief(view: HttpConnectionView): HttpConnectionBrief {
  return {
    id: view.id,
    name: view.name,
    baseUrl: view.baseUrl,
    origin: view.origin,
    methods: view.methods,
    headerNames: view.headerNames,
    internal: view.internal,
    kind: view.kind,
    deployment: view.deployment,
    siteUrl: view.siteUrl,
  };
}

function connectionAudit(view: HttpConnectionView): Record<string, unknown> {
  return { origin: view.origin, internal: view.internal, headerCount: view.headerNames.length, kind: view.kind };
}

/**
 * ⚠ REFUSED, NOT DROPPED. A model that sent a bot token and was told "saved" would believe
 * the target works; and a null for a secret would remove one a person set. Either way the
 * value is not this surface's to touch.
 */
function assertNoSecret(settings: Record<string, string | null> | undefined, channels: readonly NotifyChannelBrief[]): void {
  // Every setting some channel keeps as a secret, so a key that is one anywhere is refused everywhere.
  const secrets = new Set(channels.flatMap((channel) => channel.fields.filter((field) => field.secret).map((field) => field.key)));
  const secret = Object.keys(settings ?? {}).filter((key) => secrets.has(key));
  if (secret.length > 0) {
    throw new AppException(
      "NOTIFY_SECRET_NOT_ACCEPTED",
      `${secret.join(", ")} ${secret.length === 1 ? "is a secret" : "are secrets"}: a person sets ${secret.length === 1 ? "it" : "them"} on the admin Settings page`,
      400,
      { secret },
    );
  }
}

function targetInput(input: NotifyTargetInput): NotifyTargetInput {
  // A name typed here is stored in a column PostgreSQL refuses a NUL in: refuse it in words, not as a 500.
  assertStorable({ name: input.name });
  return {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.channel !== undefined ? { channel: input.channel } : {}),
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.settings !== undefined ? { settings: input.settings } : {}),
  };
}

function targetBrief(view: TargetView): NotifyTargetBrief {
  return {
    id: view.id,
    name: view.name,
    channel: view.channel,
    enabled: view.enabled,
    settings: view.settings,
    secrets: view.secrets,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

/**
 * A schedule given as a shape and a zone, written into the trigger the way the editor writes
 * it (`storeSchedule`: a cron in UTC when exact, else the cron in the zone).
 *
 * ⚠ AN UNKNOWN ZONE IS REFUSED, NOT READ AS UTC. The editor's own zone is the browser's and
 * always valid; a zone a model typed is neither, and falling back would move every run.
 */
function withSchedule(raw: Record<string, unknown>, schedule: WorkflowScheduleInput | undefined): { definition: Record<string, unknown>; schedule?: { cron: string; timezone: string; exact: boolean } } {
  if (!schedule) return { definition: raw };
  const refuse = (code: string, message: string): never => {
    throw new AppException("WORKFLOW_INVALID", message, 400, { issues: [{ path: "schedule", code, message }] });
  };
  if (!isTimeZone(schedule.timeZone)) refuse("TIMEZONE_INVALID", `${schedule.timeZone} is not an IANA time zone`);
  const nodes = Array.isArray(raw.nodes) ? (raw.nodes as unknown[]) : [];
  const at = nodes.findIndex((node) => typeof node === "object" && node !== null && (node as { type?: unknown }).type === "trigger.schedule");
  if (at < 0) refuse("SCHEDULE_WITHOUT_TRIGGER", "A schedule is for a workflow whose trigger is trigger.schedule");
  const stored = storeSchedule(schedule.shape, schedule.timeZone);
  const trigger = nodes[at] as { config?: Record<string, unknown> };
  const next = nodes.map((node, index) => (index === at ? { ...trigger, config: { ...(trigger.config ?? {}), cron: stored.cron, timezone: stored.timezone } } : node));
  return { definition: { ...raw, nodes: next }, schedule: stored };
}
