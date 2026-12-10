import type {
  AgentPermissionMode,
  CreateHostInput,
  DestroyPlan,
  DispatchOutcome,
  FreeSession,
  SessionLeaseInfo,
  SessionRef,
  EnrollmentStatusReport,
  ExecOutcome,
  FleetEnrollmentOffer,
  HostBrief,
  HostMetricsReport,
  HostSessionsReport,
  HostSummary,
  HostUsageReport,
  PdmuxFleetGateway,
  PdmuxTier,
  VmCreateRequest,
  VmPowerAction,
  WorkflowApprovalBrief,
  WorkflowRunEditInput,
  WorkflowRunStarted,
  WorkflowScheduleInput,
} from "@pdmux/mcp";
import { APPROVAL_GATE_NOTE } from "@pdmux/mcp";
import { applyRunEdit, isTimeZone, parseWorkflow, storeSchedule, type RunEdit, type RunEditNode } from "@pdmux/core";

import { AgentEnrollmentsService } from "../agents/agent-enrollments.service";
import { AgentExecService } from "../agents/agent-exec.service";
import { AgentUpdateService } from "../agents/agent-update.service";
import { GitService } from "../git/git.service";
import { HostServicesService } from "../hosts/host-services.service";
import { HostsService } from "../hosts/hosts.service";
import { MetricsService } from "../metrics/metrics.service";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import type { SessionDispatchService } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import type { AiProgramsService } from "../ai-programs/ai-programs.service";
import type { HttpConnectionsService } from "../http-connections/http-connections.service";
import type { WorkflowRunStatus } from "../workflows/workflow.entity";
import type { WorkflowActor, WorkflowsService } from "../workflows/workflows.service";
import { assertGateKept } from "./approval-gate";
import { activityBrief, enrollmentReport, metricsReport, sessionsReport, usageReport } from "./host-reports";

/** How long a session tool waits for its outcome before answering with the dispatch id. */
const SESSION_TOOL_WAIT_MS = 20_000;

export type FleetSessionTools = Pick<
  SessionDispatchService,
  "submit" | "waitFor" | "get" | "lease" | "releaseLease"
>;
import type { McpUserIdentity } from "./user-mcp-keys.service";

/** Who asked, as the panes of the machine show it. A coding CLI's change reads as "MCP". */
export interface VmToolActor {
  id: string;
  name: string;
}

/**
 * The machine tools, when this server runs the VM module — never in the desktop app, which
 * holds no provider credentials. Every method takes the caller's scope and resolves the host
 * in it first, the same guarantee as the rest of this gateway.
 */
export interface FleetVmTools {
  status(scope: string, hostId: string | null): Promise<unknown>;
  powerPlan(scope: string, hostId: string, action: VmPowerAction): Promise<DestroyPlan | null>;
  power(scope: string, hostId: string, action: VmPowerAction, actor: VmToolActor): Promise<{ name: string }>;
  create(scope: string, input: VmCreateRequest & { idempotencyKey: string }, actor: VmToolActor): Promise<{ hostId: string; label: string }>;
  deletePlan(scope: string, hostId: string): Promise<DestroyPlan>;
  remove(scope: string, hostId: string, confirmName: string, actor: VmToolActor): Promise<{ name: string }>;
}

/**
 * Workflows for the workflow_* tools, when this server runs the workflow module: the same
 * service the dashboard's routes call, and the two lists an author needs beside it.
 */
export interface FleetWorkflowTools {
  service: Pick<
    WorkflowsService,
    | "list" | "get" | "create" | "update" | "setEnabled" | "remove" | "versions" | "definition"
    | "runManual" | "listRuns" | "getRun" | "cancelRun" | "editRun" | "pauseRun" | "resumeRun" | "retryStep" | "skipStep" | "pendingApprovals"
  >;
  /** `workflowsEnabled`: starting anything needs it, as on the routes; reading and changing do not. */
  enabled: () => Promise<boolean>;
  programs: Pick<AiProgramsService, "catalog">;
  connections: Pick<HttpConnectionsService, "list">;
  /** A person's name as the dashboard shows it (name, else email); null when there is no such person. */
  nameOf: (userId: string) => Promise<string | null>;
}

const RUN_STATUSES: readonly WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention", "succeeded", "failed", "cancelled"];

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
      scopeLabel: string;
      /** Mutating calls only — see `recordToolAudit` at the call site. */
      audit: (entry: { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> }) => void;
      /** `null` on a server without the VM module; the vm_* tools then answer VM_PROVIDERS_UNAVAILABLE. */
      vm?: FleetVmTools | null;
      /** Automated input into sessions; `null` until the composition root provides it. */
      sessions?: FleetSessionTools | null;
      /** `null` on a server without the workflow module; the workflow tools then answer WORKFLOWS_UNAVAILABLE. */
      workflows?: FleetWorkflowTools | null;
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

  async createHost(input: CreateHostInput): Promise<FleetEnrollmentOffer> {
    // One call registers the host AND mints its code — `createWithEnrollment` exists
    // because a row in a table is not a host until a command runs on the machine.
    const created = await this.deps.hosts.createWithEnrollment(
      this.scope,
      { label: input.label ?? "", address: input.address, description: input.description, tags: input.tags },
      this.identity.userId,
    );
    this.deps.audit({ tool: "host_create", target: { type: "host", id: created.id, label: created.label } });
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

  async updateHost(hostId: string, patch: CreateHostInput & { enabled?: boolean }): Promise<HostSummary> {
    await this.deps.hosts.update(this.scope, hostId, patch);
    this.deps.audit({ tool: "host_update", target: { type: "host", id: hostId }, metadata: { fields: Object.keys(patch) } });
    return this.detail(hostId);
  }

  async enrollment(hostId: string): Promise<FleetEnrollmentOffer> {
    const host = await this.deps.hosts.get(this.scope, hostId);
    const minted = await this.deps.enrollments.create(this.scope, hostId, this.identity.userId);
    this.deps.audit({ tool: "host_install_command", target: { type: "host", id: hostId, label: host.label } });
    return this.offer(host.id, host.label, minted);
  }

  async enrollmentPlan(hostId: string): Promise<DestroyPlan | null> {
    const live = await this.deps.enrollments.current(this.scope, hostId);
    if (live) {
      this.deps.audit({
        tool: "host_install_command",
        target: { type: "host", id: hostId },
        metadata: { dryRun: true, confirmed: false },
      });
    }
    // Nothing live means nothing is voided, so minting needs no confirmation — which
    // is what keeps a fresh host frictionless.
    if (!live) return null;
    return {
      willDestroy: [
        {
          type: "enrollment-code",
          count: 1,
          note: "a live code for this host — minting a new one retires it, so an install somebody is part-way through will fail",
        },
      ],
      reversible: false,
      retryWith: { hostId, confirm: true },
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
    const removed = await this.deps.hosts.remove(this.scope, hostId);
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

  async vmCreate(input: VmCreateRequest): Promise<unknown> {
    this.assertTier("admin", "create a machine");
    const created = await this.vm.create(this.scope, { ...input, idempotencyKey: input.idempotencyKey ?? crypto.randomUUID() }, this.vmActor);
    this.deps.audit({ tool: "vm_create", target: { type: "host", id: created.hostId, label: created.label } });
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
    const out: FreeSession[] = [];
    for (const row of rows) {
      if (!row.online || (filter.hostId && row.id !== filter.hostId)) continue;
      for (const session of row.sessions) {
        const automation = session.automation;
        const activity = session.activity;
        // ⚠ FREE MEANS ALL FOUR: a person allowed it, nobody holds it, nothing waits for
        // it, and the agent judged it ready. A session it could not judge is not free.
        if (!automation?.enabled || automation.lease || automation.pending || !activity) continue;
        if (activity.state !== filter.want) continue;
        if (filter.profile && activity.profile !== filter.profile) continue;
        const backend = session.backend ?? "tmux";
        out.push({
          hostId: row.id,
          hostLabel: row.label,
          backend,
          ...(session.sessionId ? { sessionId: session.sessionId } : {}),
          ...(session.tmuxId ? { tmuxId: session.tmuxId } : {}),
          name: session.name,
          activity: activityBrief(activity),
        });
      }
    }
    return out;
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
    this.assertTier(input.permissionMode === "bypass" ? "admin" : "operate", "start an AI CLI in that mode");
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
    return { leaseId: lease.leaseId, expiresAt: lease.expiresAt, intervenedAt: lease.intervenedAt };
  }

  async sessionRelease(leaseId: string): Promise<{ released: boolean }> {
    this.assertTier("operate", "release a session");
    const released = await this.dispatcher.releaseLease(this.scope, leaseId);
    this.deps.audit({ tool: "session_release", target: { type: "lease", id: leaseId } });
    return released;
  }

  async dispatchStatus(dispatchId: string): Promise<DispatchOutcome> {
    return outcomeOf(await this.dispatcher.get(this.scope, dispatchId));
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
      name: (name ?? this.identity.userId).slice(0, 255),
      canManage: this.tier === "admin",
    }));
    return this.actor;
  }

  async workflowsList(): Promise<unknown> {
    return { workflows: await this.workflows.service.list(this.scope) };
  }

  async workflowGet(workflowId: string): Promise<unknown> {
    const { service } = this.workflows;
    const workflow = await service.get(this.scope, workflowId);
    return { workflow, versions: await service.versions(this.scope, workflowId) };
  }

  async workflowExport(workflowId: string, version?: number): Promise<unknown> {
    return this.workflows.service.definition(this.scope, workflowId, version);
  }

  async workflowCreate(input: { definition: Record<string, unknown>; schedule?: WorkflowScheduleInput }): Promise<unknown> {
    const { definition, schedule } = withSchedule(input.definition, input.schedule);
    const created = await this.workflows.service.create(this.scope, await this.workflowActor(), definition);
    this.deps.audit({ tool: "workflow_create", target: { type: "workflow", id: created.id, label: created.name }, metadata: { version: created.currentVersion, nodes: created.definition.nodes.length } });
    return { workflow: created, ...(schedule ? { schedule } : {}) };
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
    const parsed = parseWorkflow(definition);
    if (parsed.ok) {
      const current = await service.definition(this.scope, workflowId);
      try {
        assertGateKept(current, parsed.definition);
      } catch (error) {
        this.deps.audit({ tool: "workflow_update", target: { type: "workflow", id: workflowId }, metadata: { refused: "APPROVAL_NEEDS_PERSON" } });
        throw error;
      }
    }
    const updated = await service.update(this.scope, workflowId, await this.workflowActor(), definition);
    this.deps.audit({ tool: "workflow_update", target: { type: "workflow", id: updated.id, label: updated.name }, metadata: { version: updated.currentVersion, nodes: updated.definition.nodes.length } });
    return { workflow: updated, ...(schedule ? { schedule } : {}) };
  }

  async workflowSetEnabled(workflowId: string, enabled: boolean): Promise<unknown> {
    const updated = await this.workflows.service.setEnabled(this.scope, workflowId, await this.workflowActor(), enabled);
    this.deps.audit({ tool: "workflow_set_enabled", target: { type: "workflow", id: updated.id, label: updated.name }, metadata: { enabled } });
    return { workflow: updated };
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
  async workflowRunStart(workflowId: string, inputs: Record<string, unknown>): Promise<WorkflowRunStarted> {
    const { service, enabled } = this.workflows;
    if (!(await enabled())) throw Object.assign(new Error("Workflows are turned off on this server"), { code: "WORKFLOWS_DISABLED" });
    const run = await service.runManual(this.scope, workflowId, await this.workflowActor(), inputs);
    // Input keys are recorded, their values are not: an input can be a prompt.
    this.deps.audit({ tool: "workflow_run_start", target: { type: "workflow", id: workflowId }, metadata: { runId: run.id, status: run.status, inputKeys: Object.keys(inputs).slice(0, 32) } });
    return { run };
  }

  async workflowRunsList(filter: { workflowId?: string; status?: string; limit?: number }): Promise<unknown> {
    const status = RUN_STATUSES.find((value) => value === filter.status);
    return {
      runs: await this.workflows.service.listRuns(this.scope, {
        ...(filter.workflowId ? { workflowId: filter.workflowId } : {}),
        ...(status ? { status } : {}),
        limit: filter.limit ?? 20,
      }),
    };
  }

  async workflowRunGet(runId: string): Promise<unknown> {
    return this.workflows.service.getRun(this.scope, runId);
  }

  async workflowRunCancel(runId: string, revision?: number): Promise<unknown> {
    const run = await this.workflows.service.cancelRun(this.scope, runId, await this.workflowActor(), revision);
    this.deps.audit({ tool: "workflow_run_cancel", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId } });
    return { run };
  }

  async workflowRunPause(runId: string, revision: number): Promise<unknown> {
    const run = await this.workflows.service.pauseRun(this.scope, runId, await this.workflowActor(), revision);
    this.deps.audit({ tool: "workflow_run_pause", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId, revision: run.revision } });
    return { run };
  }

  async workflowRunResume(runId: string, revision: number): Promise<unknown> {
    const run = await this.workflows.service.resumeRun(this.scope, runId, await this.workflowActor(), revision);
    this.deps.audit({ tool: "workflow_run_resume", target: { type: "workflow-run", id: runId }, metadata: { workflowId: run.workflowId, revision: run.revision } });
    return { run };
  }

  /** Trying an approval again asks the person again, so it stays open to a token. */
  async workflowStepRetry(runId: string, stepId: string, revision: number): Promise<unknown> {
    const result = await this.workflows.service.retryStep(this.scope, runId, stepId, await this.workflowActor(), revision);
    this.deps.audit({ tool: "workflow_step_retry", target: { type: "workflow-run", id: runId }, metadata: { workflowId: result.run.workflowId, stepId, nodeId: result.nodeId, outcome: result.outcome } });
    return result;
  }

  /** ⚠ SKIPPING AN APPROVAL IS DECIDING IT: one that timed out stops the run, and passing over it lets the run on. */
  async workflowStepSkip(runId: string, stepId: string, revision: number): Promise<unknown> {
    const { service } = this.workflows;
    const run = await service.getRun(this.scope, runId);
    const step = run.steps.find((candidate) => candidate.id === stepId);
    if (step?.nodeType === "approval") {
      this.deps.audit({ tool: "workflow_step_skip", target: { type: "workflow-run", id: runId }, metadata: { stepId, refused: "APPROVAL_NEEDS_PERSON" } });
      throw new AppException("APPROVAL_NEEDS_PERSON", `Skipping the approval ${step.nodeId} would decide it. ${APPROVAL_NOTE}`, 403, { approval: step.nodeId });
    }
    const result = await service.skipStep(this.scope, runId, stepId, await this.workflowActor(), revision);
    this.deps.audit({ tool: "workflow_step_skip", target: { type: "workflow-run", id: runId }, metadata: { workflowId: result.run.workflowId, stepId, nodeId: result.nodeId } });
    return result;
  }

  /**
   * ⚠ THE EDIT IS TRIED ON THE RUN'S OWN COPY FIRST, read-only, and refused when it would
   * take out, change or route around an approval still ahead. An edit the engine itself
   * refuses (a stale revision, a step already started) goes on to it for its own answer.
   */
  async workflowRunEdit(runId: string, edit: WorkflowRunEditInput): Promise<unknown> {
    const { service } = this.workflows;
    const run = await service.getRun(this.scope, runId);
    // ⚠ THE PREVIEW HOLDS ONLY AT THE REVISION IT READ. A run's definition changes only with
    // its revision, and the engine applies an edit only at the revision it is given — so
    // when the two agree here, the definition checked is the one the edit will change.
    if (run.revision !== edit.revision) {
      throw new AppException("RUN_REVISION_CHANGED", "The run moved on since it was read; look at it again", 409, { revision: run.revision });
    }
    // Null is "as its version has it" — an un-edited run is checked against that, not skipped.
    const definition = run.definition ?? (await service.definition(this.scope, run.workflowId, run.version));
    const started = new Set(run.steps.filter((step) => step.started).map((step) => step.nodeId));
    const preview = applyRunEdit(definition, runEditOf(edit), started);
    if (preview.ok) {
      try {
        assertGateKept(definition, preview.definition);
      } catch (error) {
        this.deps.audit({ tool: "workflow_run_edit", target: { type: "workflow-run", id: runId }, metadata: { action: edit.action, nodeId: edit.nodeId, refused: "APPROVAL_NEEDS_PERSON" } });
        throw error;
      }
    }
    const result = await service.editRun(this.scope, runId, await this.workflowActor(), edit);
    // Ids and setting names only: a step's settings can hold a prompt.
    this.deps.audit({ tool: "workflow_run_edit", target: { type: "workflow-run", id: runId }, metadata: { workflowId: result.run.workflowId, action: edit.action, nodeId: edit.nodeId, fields: result.fields, revision: result.run.revision } });
    return result;
  }

  async workflowApprovals(): Promise<WorkflowApprovalBrief[]> {
    return this.workflows.service.pendingApprovals(this.scope, await this.workflowActor());
  }

  async aiPrograms(hostId?: string): Promise<unknown> {
    const { programs } = this.workflows;
    const hosts = hostId ? [await this.deps.hosts.get(this.scope, hostId)] : await this.deps.hosts.list(this.scope);
    return {
      programs: await programs.catalog(this.scope),
      hosts: hosts.map((host) => ({
        hostId: host.id,
        label: host.label,
        // Null is "this agent has not said", not "nothing installed".
        installed: host.aiPrograms ? host.aiPrograms.programs : null,
        checkedAt: host.aiPrograms ? host.aiPrograms.checkedAt : null,
      })),
    };
  }

  /** ⚠ NAME AND ORIGIN ONLY. A connection's headers are its secrets, and they stay on the server. */
  async httpConnections(): Promise<{ name: string; origin: string }[]> {
    const rows = await this.workflows.connections.list(this.scope);
    return rows.map((row) => ({ name: row.name, origin: row.origin }));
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

function sessionTarget(ref: SessionRef): { backend: "native" | "tmux"; sessionKey: string } {
  const sessionKey = ref.backend === "native" ? ref.sessionId : ref.tmuxId;
  if (!sessionKey) {
    throw new AppException("VALIDATION_FAILED", ref.backend === "native" ? "A native session is named by sessionId" : "A tmux session is named by tmuxId, such as $3", 400);
  }
  return { backend: ref.backend, sessionKey };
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

const APPROVAL_NOTE = APPROVAL_GATE_NOTE;

/** The engine's edit from the tool's arguments; what the engine does not take is dropped. */
function runEditOf(edit: WorkflowRunEditInput): RunEdit {
  // The engine validates the node itself (NODE_TYPE_INVALID, WORKFLOW_INVALID); this is the tool's object, passed on.
  const node = { config: {}, ...(edit.node ?? {}) } as RunEditNode & { type: string };
  if (edit.action === "delete") return { action: "delete", nodeId: edit.nodeId };
  if (edit.action === "insert") return { action: "insert", nodeId: edit.nodeId, position: edit.position ?? "after", node };
  return { action: "update", nodeId: edit.nodeId, node };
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
