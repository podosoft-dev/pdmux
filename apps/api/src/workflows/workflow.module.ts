import { JOBS, RATE_LIMIT_ROUTES, type Unsubscribe } from "@podosoft/podokit-runtime";
import { SqlWorkflowMembers, TeamWorkflowMembers } from "./approval-named";
import { betterAuthApiKeys } from "../auth/api-keys";
import { featureFlags } from "../auth/auth-config-store";
import { readFeatureFlags } from "../auth/feature-gate";
import { MEMBERSHIPS } from "../auth/memberships";
import { teamSharingEnabled } from "../fleet/team-sharing-enabled";
import { exitTextOf } from "@pdmux/core";
import { Elysia } from "elysia";

import { recordAudit } from "../common/audit-text";
import { automationEnabled } from "../automation/automation-enabled";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { WorkflowAisService } from "../ais/workflow-ais.service";
import { AutomationSlots } from "../automation/automation-slots";
import { ACCESS_POLICY, type PodokitModule } from "../core/services";
import { isDesktopRuntime } from "../desktop/local-auth";
import { ProductLogger } from "../logging/product-logger";
import { McpAuthorityService } from "../mcp/mcp-authority.service";
import { createEgressSender } from "../http-connections/http-egress";
import { WORKFLOW_DECIDE_ACTION, WorkflowNotices } from "../notifications/workflow-notices";
import { setNotifyActionHandler } from "../notify/notify-service";
import { PDMUX } from "../pdmux/pdmux.services";
import { hostAccess } from "../pdmux/pdmux.http";
import { DrainSwitch } from "./drain-switch";
import { registerFlowJobs } from "./flow-jobs";
import { nodeRunKeyRefusal } from "./node-run-key";
import { createPatternEvaluator } from "./pattern-evaluator";
import { runSessions } from "./run-sessions";
import { stepConversationsOf } from "./step-conversation";
import { WorkflowDrain } from "./workflow-drain";
import { FLOW_SWEEP_JOB, SWEEP_MS, WorkflowEngine } from "./workflow-engine";
import { WORKFLOW_CONTINUE_BUDGET, WORKFLOW_CONVERSATION_BUDGET, WORKFLOW_HOOK_BUDGET, WORKFLOW_HOOK_ROUTE, WORKFLOW_LIVE_OUTPUT_BUDGET, WORKFLOW_NODE_RUN_BUDGET, WORKFLOW_RUN_BUDGET, WORKFLOW_TRACE_BUDGET } from "./workflow.contract";
import { Workflow, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { workflowHttpPlugin } from "./workflow.http";
import { WORKFLOWS } from "./workflow.module-key";
import { WorkflowsService } from "./workflows.service";
import { workflowsEnabled } from "./workflows-enabled";

const logger = new ProductLogger("WorkflowModule");

/**
 * Workflows: saved graphs of steps that run on the fleet as their owner, from a button,
 * a schedule or a webhook. `docs/WORKFLOWS.md` is the design.
 *
 * ⚠ SERVER ONLY, like VMs. A workflow acts on hosts with nobody watching, on a schedule
 * or from a stranger's request; the desktop app is one person's laptop, and whether it
 * should do that is a decision of its own. The module stays out of a desktop runtime.
 *
 * The engine runs in the API process because the agent sockets, the command promises
 * and the session dispatch it drives live there.
 */
export const workflowModule: PodokitModule = {
  name: "pdmux.workflows",
  configure: (_env, services): void => {
    if (isDesktopRuntime()) return;
    const pdmux = services.resolve(PDMUX);
    const dataSource = pdmux.dataSource;
    const deliveries = pdmux.hostCredentialDeliveries;
    const readiness = pdmux.aiCliReadiness;
    const repos = {
      workflows: dataSource.getRepository(Workflow),
      versions: dataSource.getRepository(WorkflowVersion),
      runs: dataSource.getRepository(WorkflowRun),
      steps: dataSource.getRepository(WorkflowStep),
      notifyMemory: dataSource.getRepository(WorkflowNotifyMemory),
    };
    const queue = services.resolve(JOBS);
    const authority = new McpAuthorityService(dataSource);
    const patterns = createPatternEvaluator();
    const drainSwitch = new DrainSwitch(dataSource.manager);
    const slots = new AutomationSlots(dataSource, dataSource.getRepository(AutomationSlot));
    const ais = new WorkflowAisService(dataSource, (organizationId) => pdmux.aiPrograms.catalog(organizationId), slots);
    const engine = new WorkflowEngine({
      patterns,
      repos,
      slots,
      dispatch: pdmux.sessionDispatch,
      hosts: pdmux.hosts,
      exec: pdmux.agentExec,
      live: pdmux.agentExec.live,
      jobs: pdmux.agentJobs,
      checks: pdmux.agentChecks,
      settings: pdmux.fleetSettings,
      authority,
      queue,
      flags: { workflows: workflowsEnabled, automation: automationEnabled },
      drain: drainSwitch,
      audit: (entry) => void recordAudit(entry).catch(() => undefined),
      connections: pdmux.httpConnections,
      http: createEgressSender(),
      files: pdmux.agentFiles,
      savedFiles: pdmux.agentFiles,
      transfers: pdmux.fileTransfers,
      claims: pdmux.claims,
      sessions: runSessions({ terminals: pdmux.headlessTerminal, mux: pdmux.terminalMux, hosts: pdmux.hosts, ask: (hostId) => pdmux.agentRegistry.sendToHost(hostId, { type: "collect", what: "heartbeat" }) }),
      ...(deliveries ? { credentialsNotReady: (organizationId, hostIds) => deliveries.notReady(organizationId, hostIds) } : {}),
      ...(readiness ? { aiClisNotReady: (organizationId, programId, hostIds, programsOf) => readiness.notReady(organizationId, programId, hostIds, programsOf) } : {}),
      programs: (organizationId) => pdmux.aiPrograms.catalog(organizationId),
      ais,
      nodeRunKeyRefusal: (run) => nodeRunKeyRefusal(run, { keysOn: async () => (await readFeatureFlags(featureFlags)).apiKey, find: (keyId) => betterAuthApiKeys().find(keyId), permissions: pdmux.keyPermissions }),
      exitTextOf: async (organizationId, programId) => exitTextOf(await pdmux.aiPrograms.specs(organizationId), programId),
    });
    engine.onChange((organizationId) => pdmux.hostEvents.publishWorkflowsChanged(organizationId));
    // A command's answer that comes after this server started again goes to the step that sent it.
    pdmux.agentExec.onUnclaimed((hostId, result) => engine.takeExecResult(hostId, result));
    pdmux.agentJobs.onState((hostId, job) => engine.agentRuns.take(hostId, job));
    const stopAsking = pdmux.agentJobs.onReady((hostId) => engine.agentRuns.ready(hostId));
    pdmux.hosts.addRemovingGuard((hostId) => engine.agentRuns.leaving(hostId));
    pdmux.fleetSettings.onAutomationPaused((organizationId) => engine.automationPaused(organizationId));
    pdmux.fleetSettings.onAutomationResumed((organizationId) => engine.automationResumed(organizationId));
    pdmux.fleetSettings.onRunLimitRaised((organizationId) => engine.runLimitRaised(organizationId));
    pdmux.agentExec.live.onUnknown((hostId, commandId) => engine.liveStepOf(hostId, commandId));
    // Notify nodes, transitions and approval buttons go through PodoKit's notifier; its
    // rules decide who hears about what.
    // The same notices the heartbeat and the offline sweep send through, so one observer
    // hears all of them, the workflows' own `workflow.run.failed` included.
    const pdmuxNotices = pdmux.notices;
    const notices = new WorkflowNotices(pdmuxNotices, {
      workflows: repos.workflows,
      versions: repos.versions,
      steps: repos.steps,
      authority,
      decide: (step, option, by) => engine.decide(step, option, by),
      userName: async (userId) => {
        const rows = (await dataSource.query('SELECT "name", "email" FROM "user" WHERE "id" = $1 LIMIT 1', [userId])) as { name: string | null; email: string | null }[];
        return rows[0]?.name || rows[0]?.email || null;
      },
      // The account's language, else the site's: what PodoKit's notifier uses for the
      // person who pressed. Either may be missing (a schema without the column), so a
      // failure is "no language".
      userLocale: async (userId) => {
        const first = async (query: string, parameters: unknown[]): Promise<string | null> => {
          try {
            const rows = (await dataSource.query(query, parameters)) as { value: unknown }[];
            return typeof rows[0]?.value === "string" && rows[0].value ? rows[0].value : null;
          } catch {
            return null;
          }
        };
        return (await first('SELECT "locale" AS "value" FROM "user" WHERE "id" = $1 LIMIT 1', [userId]))
          ?? first('SELECT "value" FROM "app_setting" WHERE "key" = $1 LIMIT 1', ["site.locale"]);
      },
    });
    engine.setPorts({ notifier: notices, events: notices });
    setNotifyActionHandler(WORKFLOW_DECIDE_ACTION, notices.actionHandler());
    // A personal workflow's approvers are its owner's teammates while team sharing is on (`TeamWorkflowMembers`).
    const sqlMembers = new SqlWorkflowMembers(dataSource);
    const members = new TeamWorkflowMembers(sqlMembers, () => services.tryResolve(MEMBERSHIPS), teamSharingEnabled, (ids) => sqlMembers.userNames(ids));
    const service = new WorkflowsService(repos, engine, Date.now, (organizationId) => pdmux.aiPrograms.catalog(organizationId), members, ais);

    const drain = new WorkflowDrain({ switch: drainSwitch, runs: repos.runs, engine, workflows: workflowsEnabled, settings: pdmux.fleetSettings });

    services.resolve(ACCESS_POLICY).register("POST", WORKFLOW_HOOK_ROUTE, "public");
    const budgets = services.tryResolve(RATE_LIMIT_ROUTES);
    budgets?.register(WORKFLOW_HOOK_BUDGET);
    budgets?.register(WORKFLOW_RUN_BUDGET);
    budgets?.register(WORKFLOW_CONTINUE_BUDGET);
    budgets?.register(WORKFLOW_TRACE_BUDGET);
    budgets?.register(WORKFLOW_NODE_RUN_BUDGET);
    budgets?.register(WORKFLOW_LIVE_OUTPUT_BUDGET);
    budgets?.register(WORKFLOW_CONVERSATION_BUDGET);

    // What a run queued does not go out while the run is paused.
    pdmux.sessionDispatch.setRunLook((row) => engine.pauseHold(row));
    // Which session a run holds, where its host says it only now.
    pdmux.sessionDispatch.onLeaseTime((told) => engine.noteLeaseTime(told));
    // A step that sent something wakes when it settles, not on a timer.
    pdmux.sessionDispatch.onOutcome((row) => void engine.noteDispatch(row).catch((error: unknown) => {
      logger.warn(`Wake workflow step failed dispatch=${row.id}: ${String(error)}`);
    }));

    // An event trigger hears every notice that names its fleet; the engine queues one
    // start job per notice and decides there which workflows it starts.
    const stopObserving = pdmuxNotices.observe((notice) => void engine.noteNotice(notice).catch((error: unknown) => {
      logger.warn(`Queue workflow event failed event=${notice.event}: ${String(error)}`);
    }));

    // The workflow_* MCP tools reach the same service the routes call (`docs/MCP.md` §11).
    pdmux.mcp.setWorkflowTools({
      service,
      enabled: workflowsEnabled,
      drain,
      programs: pdmux.aiPrograms,
      installs: isDesktopRuntime() ? null : pdmux.aiCliInstalls,
      connections: pdmux.httpConnections,
      ais,
      conversations: {
        reader: stepConversationsOf(pdmux.agentFiles),
        hostScope: async (session, hostId) => (await hostAccess(pdmux, session, hostId, "GET /hosts/:hostId/files/content")).homeScope,
      },
      liveOutput: { live: pdmux.agentExec.live, registry: pdmux.agentRegistry },
      // As `actorOf` names a signed-in person: the name, else the email. Read only.
      nameOf: async (userId) => {
        const rows = (await dataSource.query('SELECT "name", "email" FROM "user" WHERE "id" = $1 LIMIT 1', [userId])) as { name: string | null; email: string | null }[];
        const row = rows[0];
        return row ? (row.name?.trim() ? row.name : row.email) : null;
      },
    });

    let unsubscribe: Unsubscribe | null = null;
    services.register(WORKFLOWS, { engine, service, ais, drain, enabled: workflowsEnabled, isServerAdmin: (userId) => authority.isServerAdmin(userId) }, () => {
      stopObserving();
      stopAsking();
      void patterns.close();
      void unsubscribe?.();
    });
    services.onStart(() => {
      registerFlowJobs(queue, engine);
      void queue.schedule(FLOW_SWEEP_JOB, FLOW_SWEEP_JOB, {}, { everyMs: SWEEP_MS }).catch(() => undefined);
      // Heartbeats wake steps waiting on a session's state; no step polls a host.
      void pdmux.hostEvents.subscribe((event) => void engine.noteHostEvent(event).catch((error: unknown) => {
        logger.warn(`Wake workflow steps failed: ${String(error)}`);
      })).then((stop) => { unsubscribe = stop; });
    });
  },
  plugin: (context) => (context.services.tryResolve(WORKFLOWS) ? workflowHttpPlugin(context) : new Elysia({ name: "pdmux.workflows.http" })),
};
