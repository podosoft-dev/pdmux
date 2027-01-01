import { CONVERSATION_SWEEP } from "../conversations/retention";
import { ConversationService } from "../conversations/conversations.service";
import { registerConversationOperations } from "../conversations/conversations-local";
import { In, type DataSource } from "typeorm";
import { AccessService, accessDependencies } from "../fleet/access";
import { ROUTE_LEVELS } from "../fleet/access-levels";
import { RATE_LIMITER } from "../rate-limit/rate-limit.module";
import { teamSharingEnabled } from "../fleet/team-sharing-enabled";
import { MEMBERSHIPS } from "../auth/memberships";
import { CLAIMS_SWEEP_JOB, ClaimsService } from "../claims/claims.service";
import { SeenOverlapsService } from "../claims/seen-overlaps.service";
import { registerClaimOperations } from "../claims/claims-local";
import { registerNoteOperations } from "../notes/notes-local";
import { SessionNote, SessionNoteMute } from "../notes/session-note.entity";
import { connectNoteCalls } from "../notes/note-calls";
import { wakeDefaultSince } from "../notes/wake-default";
import type { NoteNudge } from "../notes/note-nudge";
import { NOTES_SWEEP_JOB, SessionNotesService } from "../notes/session-notes.service";
import { registerGrantOperations } from "../automation/lease-grants-local";
import { AgentLocalService } from "../agents/agent-local.service";
import { WorkClaim } from "../claims/work-claim.entity";
import { FileTransfersService } from "../file-transfers/file-transfers.service";
import { AgentAckService } from "../agents/agent-ack.service";
import { collectNow } from "../agents/collect-now";
import { AgentAuthFailure } from "../agents/agent-auth-failure.entity";
import { AgentAuthFailuresService } from "../agents/agent-auth-failures.service";
import { AgentConfigPushService } from "../agents/agent-config-push.service";
import { AgentConfigService } from "../agents/agent-config.service";
import { AgentDetailRequestService } from "../agents/agent-detail-request.service";
import { AgentDisconnectService } from "../agents/agent-disconnect.service";
import { AgentEnrollment } from "../agents/agent-enrollment.entity";
import { AgentEnrollmentsService } from "../agents/agent-enrollments.service";
import { AgentCheckService } from "../agents/agent-check.service";
import { AgentExecService } from "../agents/agent-exec.service";
import { AgentJobsService } from "../agents/agent-jobs.service";
import { AgentFilesService } from "../agents/agent-files.service";
import { AgentIngestService } from "../agents/agent-ingest.service";
import { AgentRegistryService } from "../agents/agent-registry.service";
import {
  AgentReleaseService,
  fileSystemAgentReleases,
} from "../agents/agent-release.service";
import { AgentToken } from "../agents/agent-token.entity";
import { AgentTokensService } from "../agents/agent-tokens.service";
import { AgentAutoUpdateService } from "../agents/agent-auto-update.service";
import { AgentUpdateService } from "../agents/agent-update.service";
import { AUDIT } from "../audit/audit.module";
import type { AuditService } from "../audit/audit.service";
import type { AuthService } from "../auth/auth.service";
import { betterAuthApiKeys } from "../auth/api-keys";
import { featureFlags } from "../auth/auth-config-store";
import { AUTH, SETTINGS } from "../auth/auth.module";
import { readFeatureFlags } from "../auth/feature-gate";
import { getAuth } from "../auth/auth-provider";
import { EVENTS, JOBS, OBJECT_STORAGE } from "@podosoft/podokit-runtime";
import { guardedAudit, recordAudit } from "../common/audit-text";
import type { AuditEntry } from "../audit/audit-events";
import { automationEnabled, automationEnabledSince } from "../automation/automation-enabled";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { AutomationSlots } from "../automation/automation-slots";
import { interventionAudit } from "../automation/intervention";
import { SessionAutomationChoice } from "../automation/session-automation-choice.entity";
import { carryOlderChoices } from "../automation/carried-choices";
import { SessionAutomation } from "../automation/session-automation.entity";
import { runChipResolver } from "../workflows/run-chips";
import { SessionDispatch } from "../automation/session-dispatch.entity";
import { DISPATCH_JOB, DISPATCH_SWEEP_JOB, SessionDispatchService } from "../automation/session-dispatch.service";
import type { AppEnv } from "../config/env.validation";
import { PROVIDERS } from "../config/providers";
import { DATABASE, SHUTDOWN, type ServiceKey, type ServiceRegistry } from "../core/services";
import {
  ApplicationDatabase,
  applicationDataSourceOptions,
  superviseApplicationDatabase,
} from "../database/application-database";
import { createAppDataSource, createDataSourceOptions } from "../database/app-data-source";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { GitBlobBufferService } from "../git/git-blob-buffer.service";
import { GitDetailService } from "../git/git-detail.service";
import { GitIngestService } from "../git/git-ingest.service";
import { GitService } from "../git/git.service";
import { RepoCommit } from "../git/repo-commit.entity";
import { RepoRef } from "../git/repo-ref.entity";
import { Repo } from "../git/repo.entity";
import { HostGitRoot } from "../hosts/host-git-root.entity";
import { AiCliDeliveries } from "../ai-cli-installs/ai-cli-delivery";
import { AiCliReadiness } from "../ai-cli-installs/ai-cli-readiness";
import { AiCliInstallsService } from "../ai-cli-installs/ai-cli-installs.service";
import { VendorReader } from "../ai-cli-installs/vendor-fetch";
import { AiProgram } from "../ai-programs/ai-program.entity";
import { AiProgramsService } from "../ai-programs/ai-programs.service";
import { HttpConnection } from "../http-connections/http-connection.entity";
import { credentialsLeftOn } from "../host-credentials/held-credentials";
import { DeviceSignIns } from "../host-credentials/device-sign-ins";
import { signInKeyGone } from "../key-permissions/sign-in-key";
import { writerStands } from "../conversations/message-writer";
import { connectOutgoing, type ConversationOutgoing } from "../conversations/outgoing";
import { HostCredentialDeliveries } from "../host-credentials/host-credential-delivery";
import { HostCredentialLogins } from "../host-credentials/host-credential-logins";
import { HostTurns } from "../host-credentials/host-turns";
import { HostCredentialsService } from "../host-credentials/host-credentials.service";
import { HttpConnectionsService } from "../http-connections/http-connections.service";
import { HostGitRootsService } from "../hosts/host-git-roots.service";
import { HostService } from "../hosts/host-service.entity";
import { HostServicesService } from "../hosts/host-services.service";
import { Host } from "../hosts/host.entity";
import { HostsService } from "../hosts/hosts.service";
import { StaleHostsService } from "../hosts/stale-hosts.service";
import {
  STALE_HOSTS_CRON,
  STALE_HOSTS_JOB,
  STALE_HOSTS_QUEUE,
} from "../hosts/stale-hosts.queue";
import { DesktopRecord } from "../desktop/desktop-record.entity";
import { isDesktopRuntime } from "../desktop/local-auth";
import { HOST_OFFLINE_EVERY_MS, HOST_OFFLINE_JOB, HostOfflineNotices } from "../notifications/host-offline-notices";
import { PdmuxNotices, envInteger } from "../notifications/pdmux-notices";
import { deliveryLedger } from "../notifications/notice-ledger";
import { SessionNotices } from "../notifications/session-notices";
import { PersonalFeed } from "../notifications/personal-feed";
import { startMaintenance } from "./maintenance-jobs";
import { IdentityIcon } from "../identity-icons/identity-icon.entity";
import { IdentityIconsService } from "../identity-icons/identity-icons.service";
import { HostMcpKey } from "../mcp/host-mcp-key.entity";
import { HostMcpKeysService } from "../mcp/host-mcp-keys.service";
import { AgentKitController } from "../mcp/agent-kit.controller";
import { McpController } from "../mcp/mcp.controller";
import { routeBudget } from "../mcp/route-budget";
import { McpAuthService } from "../mcp/mcp-auth.service";
import { PodokitKeyIdentities } from "../mcp/podokit-key-identity";
import { McpAuthorityService } from "../mcp/mcp-authority.service";
import { UserMcpKey } from "../mcp/user-mcp-key.entity";
import { UserMcpKeysService } from "../mcp/user-mcp-keys.service";
import { KeyPermissionsService, startKeyPermissionsSweep } from "../key-permissions/key-permissions.service";
import { HostMetricSample } from "../metrics/host-metric-sample.entity";
import { MetricsRetentionService } from "../metrics/metrics-retention.service";
import {
  METRICS_PRUNE_CRON,
  METRICS_PRUNE_JOB,
  METRICS_QUEUE,
} from "../metrics/metrics.queue";
import { MetricsService } from "../metrics/metrics.service";
import { UserHostPref } from "../prefs/user-host-pref.entity";
import { UserLayout } from "../prefs/user-layout.entity";
import { CloudflareService } from "../integrations/cloudflare.service";
import { HostConnector } from "../integrations/host-connector.entity";
import { IntegrationConnection } from "../integrations/integration-connection.entity";
import { ExposureNames } from "../integrations/exposure-names";
import { ServiceExposure } from "../integrations/service-exposure.entity";
import { LayoutHosts } from "../prefs/layout-hosts";
import { PrefsService } from "../prefs/prefs.service";
import { notifyAdminTools, serverAdminTools } from "../mcp/notify-admin";
import { HeadlessTerminal } from "../terminal/headless-terminal";
import { TerminalRelayService } from "../terminal/terminal-relay.service";
import { hostListChanged } from "./host-change";
import { HostEvents } from "./host-events";
import { SessionPictureService } from "../terminal/session-picture.service";
import { TerminalMuxController } from "../terminal/terminal-mux.controller";
import { runSessions } from "../workflows/run-sessions";
import { addSessionFacts } from "../terminal/session-facts";
import { SessionRenames, isSessionRenamedEvent } from "../terminal/session-renames";

export interface PdmuxServices {
  dataSource: DataSource;
  database: ApplicationDatabase;
  auth: AuthService;
  audit: AuditService;
  fleetSettings: FleetSettingsService;
  /** The one access decision for hosts, terminal sessions and workflows, team shares included. */
  access: AccessService;
  hosts: HostsService;
  hostServices: HostServicesService;
  hostGitRoots: HostGitRootsService;
  aiPrograms: AiProgramsService;
  /** Values kept encrypted for the hosts they are assigned to. */
  aiCliInstalls: AiCliInstallsService;
  hostCredentials: HostCredentialsService;
  /** Null in the desktop app, which keeps no credentials. */
  hostCredentialDeliveries: HostCredentialDeliveries | null;
  /** Null on the desktop, where no AI CLI is installed for anybody. */
  aiCliReadiness: AiCliReadiness | null;
  /** Null on a desktop, like the deliveries. */
  deviceSignIns: DeviceSignIns | null;
  httpConnections: HttpConnectionsService;
  /**
   * The notices pdmux sends. On the desktop there is no notifier, so they reach only the
   * personal feed (and the observers, of which the desktop has none). Workflows observe it.
   */
  notices: PdmuxNotices;
  /** What every client reads to tell its person (`GET /notifications`, `docs/NOTIFICATIONS.md`). */
  personalFeed: PersonalFeed;
  metrics: MetricsService;
  git: GitService;
  gitIngest: GitIngestService;
  agentRegistry: AgentRegistryService;
  agentAck: AgentAckService;
  agentTokens: AgentTokensService;
  agentEnrollments: AgentEnrollmentsService;
  agentAuthFailures: AgentAuthFailuresService;
  agentConfig: AgentConfigService;
  agentIngest: AgentIngestService;
  agentExec: AgentExecService;
  agentJobs: AgentJobsService;
  /** Asks a host what a session did (`session.check`): verdicts only. */
  agentChecks: AgentCheckService;
  agentFiles: AgentFilesService;
  fileTransfers: FileTransfersService;
  agentUpdates: AgentUpdateService;
  terminalRelay: TerminalRelayService;
  terminalMux: TerminalMuxController;
  headlessTerminal: HeadlessTerminal;
  sessionPictures: SessionPictureService;
  prefs: PrefsService;
  /** Absent on the desktop runtime: only a server knows who is in which organization. */
  layoutHosts?: LayoutHosts;
  hostMcpKeys: HostMcpKeysService;
  userMcpKeys: UserMcpKeysService;
  /** What an administrator allowed single API keys for a time, and the one check that asks it. */
  keyPermissions: KeyPermissionsService;
  mcpAuth: McpAuthService;
  mcp: McpController;
  agentKit: AgentKitController;
  staleHosts: StaleHostsService;
  metricsRetention: MetricsRetentionService;
  cloudflare: CloudflareService;
  hostEvents: HostEvents;
  sessionDispatch: SessionDispatchService;
  /** Work claims (`docs/CLAIMS.md`): signals of what sessions are working on, never locks. */
  claims: ClaimsService;
  /** Session notes (`docs/SESSION-NOTES.md`): text left for a session, read by the program in it. */
  notes: SessionNotesService;
  conversations: ConversationService;
  /** A chat's messages that its record does not have yet. */
  conversationOutgoing: ConversationOutgoing;
  /** A person's "ask it to read its notes" (`POST /notes/nudge`). */
  noteNudge: NoteNudge;
}

export const PDMUX = Symbol("pdmux") as ServiceKey<PdmuxServices>;
const PDMUX_LIFECYCLE = Symbol("pdmux-lifecycle") as ServiceKey<TerminalRelayService>;
const PDMUX_BACKGROUND = Symbol("pdmux-background") as ServiceKey<{ stops: (() => void | Promise<void>)[] }>;

export function createPdmuxServices(services: ServiceRegistry, env: AppEnv): PdmuxServices {
  const dataSource = createAppDataSource(applicationDataSourceOptions(createDataSourceOptions(), env));
  const storage = services.resolve(OBJECT_STORAGE);
  const events = new HostEvents(services.resolve(EVENTS));
  const auth = services.resolve(AUTH);
  // ⚠ Every audit write of app code goes through the guard: see `common/audit-text.ts`.
  const audit = guardedAudit(services.resolve(AUDIT));
  // What the API starts in the background (maintenance schedules, notification sweeps)
  // and stops on shutdown.
  const background = { stops: [] as (() => void | Promise<void>)[] };
  services.register(PDMUX_BACKGROUND, background, async () => {
    for (const stop of background.stops.splice(0)) await stop();
  });

  const fleetSettings = new FleetSettingsService(dataSource.getRepository(FleetSetting));
  // Memberships are resolved per decision: PodoKit registers them while the modules configure, and the desktop has none.
  const access = new AccessService(accessDependencies(dataSource, () => services.tryResolve(MEMBERSHIPS), teamSharingEnabled));
  const releases = new AgentReleaseService(fileSystemAgentReleases);
  const hosts = new HostsService(
    dataSource.getRepository(Host),
    dataSource.getRepository(HostService),
    dataSource.getRepository(HostGitRoot),
    fleetSettings,
    releases,
    dataSource,
    dataSource.getRepository(ServiceExposure),
  );
  // Late-bound: the claims service needs the notices, which are built further down.
  let claimsOf: ClaimsService | null = null;
  let notesOf: SessionNotesService | null = null;
  const aiCliInstalls = new AiCliInstallsService(dataSource, hosts, new VendorReader());
  hosts.setListChangeListener((change) => {
    hostListChanged(change, events, claimsOf, notesOf);
    // A new host, other tags or another account: what is to be installed on it may be something else now.
    if (!isDesktopRuntime() && ["host.created", "host.edited", "host.moved"].includes(change.type)) void aiCliInstalls.settled(change.scopeId);
    if (change.type === "host.moved") void conversations.hostLeft(change.hostId, change.scopeId).catch(() => undefined);
  });
  const hostServices = new HostServicesService(dataSource.getRepository(HostService), hosts);
  const hostGitRoots = new HostGitRootsService(dataSource.getRepository(HostGitRoot), hosts);
  const aiPrograms = new AiProgramsService(dataSource.getRepository(AiProgram));
  const httpConnections = new HttpConnectionsService(dataSource.getRepository(HttpConnection));
  const hostCredentials = new HostCredentialsService(dataSource, hosts);
  // The desktop app keeps none, so nothing there waits for it.
  if (!isDesktopRuntime()) hosts.setCredentialGate(hostCredentials);
  const cloudflare = new CloudflareService(
    dataSource.getRepository(IntegrationConnection),
    dataSource.getRepository(HostConnector),
    dataSource.getRepository(ServiceExposure),
    hosts,
    hostServices,
    new ExposureNames(dataSource),
  );
  const metrics = new MetricsService(dataSource.getRepository(HostMetricSample));
  const gitDetails = new GitDetailService(storage);
  const gitBlobs = new GitBlobBufferService();
  const git = new GitService(
    dataSource.getRepository(Repo),
    dataSource.getRepository(RepoRef),
    dataSource.getRepository(RepoCommit),
    gitDetails,
    gitBlobs,
    hosts,
  );
  const gitIngest = new GitIngestService(
    dataSource.getRepository(Repo),
    dataSource.getRepository(RepoRef),
    dataSource.getRepository(RepoCommit),
    gitDetails,
    gitBlobs,
  );

  const agentRegistry = new AgentRegistryService();
  const agentAck = new AgentAckService(git, agentRegistry);
  const agentExec = new AgentExecService(agentRegistry, hosts);
  const agentJobs = new AgentJobsService(agentRegistry);
  const agentChecks = new AgentCheckService(agentRegistry);
  const agentFiles = new AgentFilesService(agentRegistry, hosts);
  const fileTransfers = new FileTransfersService(dataSource, agentFiles, hosts);
  const sessionPictures = new SessionPictureService({ files: agentFiles, hosts, registry: agentRegistry });
  const agentConfig = new AgentConfigService(fleetSettings, hostServices, hostGitRoots, cloudflare, aiPrograms);
  const disconnect = new AgentDisconnectService(hosts, agentRegistry, agentExec.live);
  const agentTokens = new AgentTokensService(dataSource.getRepository(AgentToken), hosts, disconnect);
  const agentEnrollments = new AgentEnrollmentsService(
    dataSource.getRepository(AgentEnrollment),
    hosts,
    agentTokens,
  );
  const agentAuthFailures = new AgentAuthFailuresService(
    dataSource.getRepository(AgentAuthFailure),
    hosts,
  );
  const agentUpdates = new AgentUpdateService(hosts, agentRegistry, releases);
  const agentAutoUpdates = new AgentAutoUpdateService(hosts, agentRegistry, releases, agentUpdates, fleetSettings);
  void events.subscribe((event: unknown): void => agentAutoUpdates.handleEvent(event));
  agentAutoUpdates.start();
  const agentIngest = new AgentIngestService(
    hosts,
    metrics,
    gitIngest,
    fleetSettings,
    events,
    agentRegistry,
    agentAck,
    agentExec,
    agentFiles,
  );
  agentIngest.setJobs(agentJobs);
  const hostTurns = new HostTurns();
  const credentialNews = {
    audit: (entry: AuditEntry): void => void recordAudit(entry).catch(() => undefined),
    changed: (hostId: string): void => {
      events.publish({ type: "host.credentials-changed", hostId });
      aiCliReadiness?.look(hostId);
    },
  };
  const credentialLogins = isDesktopRuntime() ? null : new HostCredentialLogins({ dataSource, credentials: hostCredentials, registry: agentRegistry, exec: agentExec, turns: hostTurns, ...credentialNews });
  const hostCredentialDeliveries = credentialLogins ? new HostCredentialDeliveries({ dataSource, credentials: hostCredentials, registry: agentRegistry, ...credentialNews, logins: credentialLogins }) : null;
  const aiClisChanged = (hostId: string): void => { events.publish({ type: "host.ai-clis-changed", hostId }); };
  const aiCliReadiness = credentialLogins ? new AiCliReadiness({ dataSource, registry: agentRegistry, exec: agentExec, turns: hostTurns, logins: credentialLogins, changed: aiClisChanged }) : null;
  const deviceSignIns = isDesktopRuntime() ? null : new DeviceSignIns({
    hosts, jobs: agentJobs, turns: hostTurns, audit: credentialNews.audit,
    keyGone: (by) => signInKeyGone(by, { keysOn: async () => (await readFeatureFlags(featureFlags)).apiKey, find: (keyId) => betterAuthApiKeys().find(keyId), permissions: keyPermissions }),
  });
  if (deviceSignIns) {
    agentJobs.keptBy(deviceSignIns);
    // ⚠ BEFORE ANY CONNECTION'S OWN: a host whose socket is closed cannot be told to stop anything.
    services.resolve(SHUTDOWN).onShutdown(() => deviceSignIns.close());
  }
  if (hostCredentialDeliveries) {
    hostCredentials.setDelivery(hostCredentialDeliveries);
    agentIngest.setCredentials(hostCredentialDeliveries);
    agentEnrollments.onRedeemed((hostId) => hostCredentialDeliveries.registeredAgain(hostId));
  }
  const aiCliDeliveries = isDesktopRuntime() ? null : new AiCliDeliveries({
    dataSource, installs: aiCliInstalls, registry: agentRegistry,
    audit: (entry) => void recordAudit(entry).catch(() => undefined),
    changed: aiClisChanged,
    installed: (hostId, programId) => aiCliReadiness?.installed(hostId, programId),
  });
  if (aiCliDeliveries) {
    aiCliInstalls.setDelivery(aiCliDeliveries);
    agentIngest.setAiClis(aiCliDeliveries);
  }
  const configPush = new AgentConfigPushService(
    fleetSettings,
    hostServices,
    hostGitRoots,
    hosts,
    agentConfig,
    agentRegistry,
    cloudflare,
    aiPrograms,
  );
  const detailRequests = new AgentDetailRequestService(git, agentRegistry);
  const terminalRelay = new TerminalRelayService(agentRegistry);
  // Tmux renames made through pdmux, learned by every replica through the host event bus.
  const sessionRenames = new SessionRenames();
  hosts.setSessionRenames(sessionRenames);
  void events.subscribe((event: unknown): void => {
    if (isSessionRenamedEvent(event)) sessionRenames.record(event);
  });
  const terminalMux = new TerminalMuxController(agentExec, agentRegistry, hosts, (event) => {
    sessionRenames.record(event);
    events.publish(event);
  }, access);

  // Automated input into sessions. Every request goes through PodoKit's queue and the
  // slots table; the job runs here, in the process that holds the agent sockets.
  const queue = services.resolve(JOBS);
  const automationSlots = new AutomationSlots(dataSource, dataSource.getRepository(AutomationSlot));
  const sessionDispatch = new SessionDispatchService(
    {
      dispatches: dataSource.getRepository(SessionDispatch),
      choices: dataSource.getRepository(SessionAutomationChoice),
      automations: dataSource.getRepository(SessionAutomation),
    },
    automationSlots,
    hosts,
    fleetSettings,
    agentRegistry,
    queue,
    automationEnabled,
  );
  sessionDispatch.setRunChips(runChipResolver(dataSource));
  sessionDispatch.onChange((hostId) => events.publish({ type: "host.automation-changed", hostId }));
  // The request was audited when it was made; this records what came of it. Length
  // and code only: the text is the caller's, and never part of the trail.
  sessionDispatch.onOutcome((row) => void recordAudit({
    action: `session.dispatch.${row.status}`,
    actorId: row.requestedById,
    actorName: row.requestedByName,
    targetType: "host",
    targetId: row.hostId,
    metadata: { dispatchId: row.id, action: row.action, backend: row.backend, sessionKey: row.sessionKey, code: row.code, textBytes: row.textBytes, via: row.via },
  }).catch(() => undefined));
  // A person stopped a lease: the source and the tag only (`interventionAudit`).
  sessionDispatch.onIntervened(({ slot, target, by }) => {
    void recordAudit(interventionAudit({
      leaseId: slot.holderId, ownerId: slot.ownerId, hostId: target.hostId, backend: target.backend, sessionKey: target.sessionKey, by,
    })).catch(() => undefined);
    // The run's page says it stopped, so an open one reads the run again.
    if (slot.runId) events.publishWorkflowsChanged(slot.organizationId);
  });
  addSessionFacts(hosts, sessionDispatch, terminalRelay);
  agentIngest.setDispatches(sessionDispatch);
  agentIngest.setChecks(agentChecks);

  const authority = new McpAuthorityService(dataSource);
  const keyPermissions = new KeyPermissionsService(dataSource, (userId) => authority.isServerAdmin(userId));
  keyPermissions.onTakenBack(({ keyId, permission }) => { if (permission === "hosts:ai-sign-in") deviceSignIns?.takenBack(keyId); });
  const hostMcpKeys = new HostMcpKeysService(dataSource.getRepository(HostMcpKey), hosts);
  const userMcpKeys = new UserMcpKeysService(dataSource.getRepository(UserMcpKey), authority);
  // The desktop shell turns personal API keys off and has no account page to make one.
  const mcpAuth = new McpAuthService(hostMcpKeys, userMcpKeys, isDesktopRuntime() ? null : new PodokitKeyIdentities(authority));
  const mcp = new McpController(
    mcpAuth,
    hosts,
    fleetSettings,
    hostServices,
    metrics,
    git,
    agentEnrollments,
    agentExec,
    agentUpdates,
  );
  mcp.setKeyPermissions(keyPermissions);
  mcp.setAiHostTools(deviceSignIns && aiCliReadiness ? { installs: aiCliInstalls, signIns: deviceSignIns, readiness: aiCliReadiness } : null);
  mcp.setCredentialTools(isDesktopRuntime() ? null : hostCredentials);
  mcp.setSessionTools(sessionDispatch, aiPrograms);
  const limiter = services.tryResolve(RATE_LIMITER);
  mcp.setPictureTools(
    { service: sessionPictures, scopeFor: async (session, hostId, sessionKey) => (await access.session(session, hostId, sessionKey, ROUTE_LEVELS["POST /terminal/:hostId/sessions/picture"]!.need)).homeScope },
    limiter && ((asked) => routeBudget(limiter, asked)),
  );
  mcp.setHostSetupTools({
    gitRoots: hostGitRoots,
    cloudflare,
    collect: (hostId, what) => collectNow({ agentRegistry, agentAck }, hostId, what),
  });
  mcp.setConnectionTools(cloudflare);
  mcp.setHostKeyTools({ tokens: agentTokens, mcpKeys: hostMcpKeys, agents: agentRegistry });
  mcp.setFileTools({ files: agentFiles, connected: (hostId) => agentRegistry.isConnected(hostId) });
  // As `actorOf` names a signed-in person: the name, else the email. Read only.
  const personName = async (userId: string): Promise<string | null> => {
    const rows = (await dataSource.query('SELECT "name", "email" FROM "user" WHERE "id" = $1 LIMIT 1', [userId])) as { name: string | null; email: string | null }[];
    const row = rows[0];
    return row ? (row.name?.trim() ? row.name : row.email) : null;
  };
  const headlessTerminal = new HeadlessTerminal({
    relay: terminalRelay,
    hosts,
    bufferBytes: async (scopeId) => (await fleetSettings.resolve(scopeId)).terminalBufferBytes,
  });
  mcp.setTerminalTools({
    client: headlessTerminal,
    mux: terminalMux,
    // As a workflow run waits for a session it just opened to be listed, shorter: a model is waiting on the call.
    report: runSessions({ terminals: headlessTerminal, mux: terminalMux, hosts, waitMs: 2_000, ask: (hostId) => agentRegistry.sendToHost(hostId, { type: "collect", what: "heartbeat" }) }).report,
    nameOf: personName,
  });
  // Both modules configure before this one (app.ts), so each is there unless it is not installed.
  mcp.setAdminTools({
    connections: httpConnections,
    isServerAdmin: (userId) => authority.isServerAdmin(userId),
    assertMayManageFleet: (key) => authority.assertMayManageFleet(key),
    assertMayReadFleetSetup: (userId, scopeId) => authority.assertMayReadFleetSetup(userId, scopeId),
    programs: aiPrograms,
    fleetSettings,
    flags: services.tryResolve(SETTINGS) ?? null,
    notify: notifyAdminTools(services),
  });
  mcp.setServerAdminTools(serverAdminTools(services, { audit, agentAuthFailures }));
  mcp.setIdentityIcons(new IdentityIconsService(dataSource.getRepository(IdentityIcon)));
  const agentKit = new AgentKitController();
  const prefs = new PrefsService(
    dataSource.getRepository(UserLayout),
    dataSource.getRepository(UserHostPref),
    hosts,
    events,
  );
  const staleHosts = new StaleHostsService(dataSource.getRepository(Host), fleetSettings, (hostId) => credentialsLeftOn(dataSource.manager, hostId));
  const metricsRetention = new MetricsRetentionService(
    dataSource.getRepository(Host),
    fleetSettings,
    metrics,
  );

  // The personal feed is on both runtimes; the operator notifier only on the server: the
  // desktop shell has no notification targets and nobody to page.
  const personalFeed = new PersonalFeed();
  // The one delivery channel today: a detail-free `notifications.changed` on the stream.
  personalFeed.addChannel({ deliver: (scopeId) => events.publishNotificationsChanged(scopeId), withdraw: (scopeId) => events.publishNotificationsChanged(scopeId) });
  const desktop = isDesktopRuntime();
  const notices = new PdmuxNotices(desktop ? null : undefined);
  notices.setFeed(personalFeed);
  const hostOffline = desktop
    ? null
    : new HostOfflineNotices(dataSource.getRepository(Host), notices, {
      afterSec: envInteger(process.env.PDMUX_NOTIFY_OFFLINE_AFTER_SEC, 300, 60, 7 * 24 * 60 * 60),
      isConnected: (hostId) => agentRegistry.isConnected(hostId),
    });
  // The person's own screens, language and notices, as `/prefs`, `/account/locale` and `/notifications` serve them.
  mcp.setAccountTools({
    prefs,
    locale: {
      read: async (userId) => {
        const rows = (await dataSource.query('SELECT "locale" FROM "user" WHERE "id" = $1 LIMIT 1', [userId])) as { locale: string | null }[];
        return rows[0]?.locale || null;
      },
      // Through Better Auth, as the route writes it, so sessions it keeps elsewhere see the change.
      write: async (userId, locale) => {
        await (await getAuth().$context).internalAdapter.updateUser(userId, { locale });
      },
    },
    feed: personalFeed,
  });
  // Work claims, on both runtimes: they need only the database and the notices.
  const claims = new ClaimsService(
    dataSource.getRepository(WorkClaim),
    {
      get: (organizationId, hostId) => hosts.get(organizationId, hostId),
      labels: async (ids) => {
        if (ids.length === 0) return new Map();
        const rows = await dataSource.getRepository(Host).find({ where: { id: In([...ids]) }, select: { id: true, label: true } });
        return new Map(rows.map((row) => [row.id, row.label]));
      },
    },
    events,
    notices,
  );
  claims.attachSeen(new SeenOverlapsService({
    repos: dataSource.getRepository(Repo),
    hosts: dataSource.getRepository(Host),
    workingDiff: (hostId, repoId) => gitDetails.getWorkingDiff(hostId, repoId),
    gitIntervalSec: async (organizationId) => (await fleetSettings.resolve(organizationId)).gitIntervalSec,
  }));
  claimsOf = claims;
  // ⚠ THIS STORE IS THE ONE THAT ENDS LEASES: the dispatch service takes, releases and expires
  // every lease row through it; the workflow engine's own store never deletes one.
  automationSlots.onEnded((rows) => claims.leasesEnded(rows));
  agentIngest.setClaims(claims);
  // Session notes, on both runtimes: the database and the host reports, nothing else.
  const notes = new SessionNotesService(
    dataSource.getRepository(SessionNote),
    dataSource.getRepository(SessionNoteMute),
    { get: (organizationId, hostId) => hosts.get(organizationId, hostId), reported: (organizationId, label) => hosts.reported(organizationId, label) },
    events,
    async (organizationId) => (await fleetSettings.resolve(organizationId)).sessionNoteRetentionDays,
  );
  const conversations = new ConversationService(dataSource, access, agentRegistry, Date.now, events);
  agentIngest.setConversations(conversations);
  sessionDispatch.setChatActive((id) => conversations.active(id));
  const conversationOutgoing = connectOutgoing({
    db: dataSource, registry: agentRegistry, hosts, dispatches: sessionDispatch, events,
    grants: (session, chat) => conversations.grants(session, chat),
    // The desktop has one person, no organizations and no keys.
    standing: async (writer) => isDesktopRuntime() || writerStands(writer, {
      authority, permissions: keyPermissions, keysOn: async () => (await readFeatureFlags(featureFlags)).apiKey, find: (keyId) => betterAuthApiKeys().find(keyId),
    }),
  }, conversations);
  const chatsFollow = (hostId: string): void => void conversations.connectionChanged(hostId).catch(() => undefined);
  agentRegistry.onHostConnect(chatsFollow);
  agentRegistry.onHostDisconnect(chatsFollow);
  notesOf = notes;
  claims.setNotes(notes);
  agentIngest.setNotes(notes);
  // A note that waits calls a person, lets one ask the session to read it, or wakes the session where that is on.
  const { nudge: noteNudge, wake: noteWake } = connectNoteCalls({
    notes, hosts, dispatches: sessionDispatch, notices, ingest: agentIngest, audit: recordAudit,
    defaultSince: wakeDefaultSince(fleetSettings, automationEnabledSince),
    repos: {
      notes: dataSource.getRepository(SessionNote),
      mutes: dataSource.getRepository(SessionNoteMute),
      dispatches: dataSource.getRepository(SessionDispatch),
    },
  });
  mcp.setClaimTools(claims);
  mcp.setNoteTools({ service: notes, nameOf: personName });
  // Questions a session asks through its agent (`pdmux-agent claim …`), answered as that session.
  const agentLocal = new AgentLocalService(hosts, (hostId, frame) => agentRegistry.sendToHost(hostId, frame));
  registerConversationOperations(agentLocal, conversations);
  registerClaimOperations(agentLocal, claims, recordAudit);
  registerGrantOperations(agentLocal, automationSlots);
  registerNoteOperations(agentLocal, notes, claims, recordAudit, (hostId) => agentRegistry.isConnected(hostId), (organizationId, to, noteId) => noteWake.wakesFor(organizationId, to, noteId),
    (organizationId, ref, unread, counted) => noteWake.mayWake(organizationId, ref, unread, counted),
    (organizationId, noteIds) => noteWake.failedFor(organizationId, noteIds));
  agentIngest.setLocal(agentLocal);
  agentIngest.setNotices(new SessionNotices(notices, desktop
    // No usage alerts on the desktop: they are an operator event, and it has no notifier.
    ? { usagePct: 0 }
    : {
      usagePct: envInteger(process.env.PDMUX_NOTIFY_USAGE_PCT, 90, 0, 100),
      // The notifier's own connection, resolved per lookup: the notifier module registers it.
      ledger: deliveryLedger(() => services.resolve(DATABASE).sql),
    }));
  // The transfer service resumes what the previous process left behind, which
  // needs the database, so it starts once the first connection is made.
  // ⚠ The sessions somebody closed on the version before this one come first: they are open until they are read.
  const database = new ApplicationDatabase(dataSource, {
    start: async () => {
      await carryOlderChoices(dataSource);
      await fileTransfers.initialize();
    },
    stop: () => fileTransfers.close(),
  });
  superviseApplicationDatabase(services, database);
  services.onStart(() => {
    hosts.setConnectedProbe((hostId) => agentRegistry.isConnected(hostId));
	hosts.setTerminalProbe((hostId) => agentRegistry.terminalAbility(hostId));
    cloudflare.connect();
    if (aiCliReadiness) background.stops.push(aiCliReadiness.start());
    if (aiCliDeliveries) background.stops.push(aiCliDeliveries.start());
    if (hostCredentialDeliveries) {
      background.stops.push(hostCredentialDeliveries.start());
      // ⚠ AFTER THE TUNNEL'S: that one can fail, and the host then stays, with its credentials.
      hosts.addRemovingListener((hostId, organizationId) => hostCredentialDeliveries.leave(hostId, organizationId));
    }
    if (deviceSignIns) {
      background.stops.push(agentRegistry.onHostConnect((hostId) => deviceSignIns.connected(hostId)));
      hosts.addRemovingListener((hostId) => deviceSignIns.leave(hostId));
    }
    agentEnrollments.connect();
    disconnect.connect();
    configPush.connect();
    detailRequests.connect();
    terminalRelay.attach();
    background.stops.push(sessionPictures.start());
    void queue.process(DISPATCH_JOB, (payload) => sessionDispatch.run(payload));
    void queue.process(DISPATCH_SWEEP_JOB, () => sessionDispatch.sweep());
    void queue.schedule(DISPATCH_SWEEP_JOB, DISPATCH_SWEEP_JOB, {}, { everyMs: 60_000 }).catch(() => undefined);
    void queue.process(CLAIMS_SWEEP_JOB, async () => { await claims.sweep(); });
    void queue.schedule(CLAIMS_SWEEP_JOB, CLAIMS_SWEEP_JOB, {}, { everyMs: 60_000 }).catch(() => undefined);
    void queue.process(NOTES_SWEEP_JOB, async () => { await notes.sweep(); });
    void queue.schedule(NOTES_SWEEP_JOB, NOTES_SWEEP_JOB, {}, { everyMs: 60_000 }).catch(() => undefined);
    startKeyPermissionsSweep(queue, keyPermissions);
    void startMaintenance(queue, [
      { id: CONVERSATION_SWEEP, name: CONVERSATION_SWEEP, cron: "0 * * * *", intervalMs: 60 * 60_000, run: () => conversations.sweep() },
      { id: STALE_HOSTS_JOB, name: STALE_HOSTS_QUEUE, cron: STALE_HOSTS_CRON, intervalMs: 24 * 60 * 60_000, run: () => staleHosts.runOnce() },
      { id: METRICS_PRUNE_JOB, name: METRICS_QUEUE, cron: METRICS_PRUNE_CRON, intervalMs: 60 * 60_000, run: () => metricsRetention.runOnce() },
    ], { runsHere: PROVIDERS.jobs === "local" }).then((stops) => background.stops.push(...stops), () => undefined);
    if (hostOffline) {
      // In this process with either provider: it asks the agent registry, which lives here.
      void queue.process(HOST_OFFLINE_JOB, async () => {
        await hostOffline.sweep();
      }).then((stop) => background.stops.push(stop), () => undefined);
      void queue.schedule(HOST_OFFLINE_JOB, HOST_OFFLINE_JOB, {}, { everyMs: HOST_OFFLINE_EVERY_MS }, { keepCompleted: 0, keepFailed: 20 }).catch(() => undefined);
    }
  });
  // Registered after the database, so it closes first.
  services.register(PDMUX_LIFECYCLE, terminalRelay, () => terminalRelay.detach());

  const result: PdmuxServices = {
    dataSource,
    database,
    auth,
    audit,
    fleetSettings,
    access,
    hosts,
    hostServices,
    hostGitRoots,
    aiPrograms,
    aiCliInstalls,
    hostCredentials,
    hostCredentialDeliveries,
    aiCliReadiness,
    deviceSignIns,
    httpConnections,
    notices,
    personalFeed,
    metrics,
    git,
    gitIngest,
    agentRegistry,
    agentAck,
    agentTokens,
    agentEnrollments,
    agentAuthFailures,
    agentConfig,
    agentIngest,
    agentExec,
    agentJobs,
    agentChecks,
    agentFiles,
    agentUpdates,
    fileTransfers,
    terminalRelay,
    terminalMux,
    headlessTerminal,
    sessionPictures,
    prefs,
    ...(desktop ? {} : { layoutHosts: new LayoutHosts(dataSource.getRepository(Host), dataSource.getRepository(DesktopRecord), async (userId, organizationId) => (await services.resolve(MEMBERSHIPS).organizationRoles(userId, organizationId)) !== null) }),
    hostMcpKeys,
    userMcpKeys,
    keyPermissions,
    mcpAuth,
    mcp,
    agentKit,
    staleHosts,
    metricsRetention,
    cloudflare,
    hostEvents: events,
    sessionDispatch,
    claims,
    notes,
    conversations,
    conversationOutgoing,
    noteNudge,
  };
  services.register(PDMUX, result);
  return result;
}
