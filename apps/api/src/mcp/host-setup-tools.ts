import type {
  CollectWhat,
  DestroyItem,
  DestroyPlan,
  ExposureInput,
  GitRootInput,
  HostIconInput,
  HostServiceInput,
  PdmuxHostSetupGateway,
  PdmuxTier,
  VmLinkInput,
} from "@pdmux/mcp";

import type { AgentEnrollmentsService } from "../agents/agent-enrollments.service";
import type { CollectResult } from "../agents/collect-now";
import { AppException } from "../common/app-exception";
import type { CredentialGranter } from "../fleet/credential-grant";
import { permissionAudit } from "../key-permissions/key-permissions.service";
import { credentialItems, effectsAudit, expecting, listening } from "./credential-tools";
import { dto } from "../common/dto";
import { CreateHostGitRootDto, UpdateHostGitRootDto } from "../hosts/dto/host-git-root.dto";
import { HostIconDto } from "../hosts/dto/host-icon.dto";
import { CreateHostServiceDto, ReorderHostServicesDto, UpdateHostServiceDto } from "../hosts/dto/host-service.dto";
import { ReorderHostsDto } from "../hosts/dto/reorder-hosts.dto";
import type { HostGitRootsService } from "../hosts/host-git-roots.service";
import type { HostServicesService } from "../hosts/host-services.service";
import type { Host } from "../hosts/host.entity";
import type { HostsService } from "../hosts/hosts.service";
import type { CloudflareService, ServiceExposureView } from "../integrations/cloudflare.service";
import { CreateServiceExposureDto, UpdateServiceExposureDto } from "../integrations/dto/cloudflare.dto";
import { LinkHostVmDto } from "../vm/dto/vm.dto";
import type { FleetVmTools } from "./fleet-gateway";

/** What these tools need beyond what the fleet gateway already holds. */
export interface FleetHostSetupDeps {
  gitRoots: Pick<HostGitRootsService, "list" | "get" | "create" | "update" | "remove">;
  cloudflare: Pick<CloudflareService, "listForHost" | "createExposure" | "updateExposure" | "removeExposure">;
  collect: (hostId: string, what: CollectWhat) => Promise<CollectResult>;
}

type AuditEntry = { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> };

const PLANNED = { dryRun: true, confirmed: false } as const;
const CONFIRMED = { dryRun: false, confirmed: true } as const;

function exposureItems(exposure: ServiceExposureView, last: boolean): DestroyItem[] {
  return [
    { type: "public-hostname", id: exposure.id, label: exposure.hostname, note: "its DNS record and tunnel route are removed" },
    ...(exposure.mode === "access" ? [{ type: "access-application", label: exposure.hostname }] : []),
    ...(last ? [{ type: "tunnel", note: "the host's last public hostname: its tunnel is deleted" }] : []),
  ];
}

/**
 * The host page's changes, for a fleet token: the same services and the same request rules (DTOs)
 * as the REST routes.
 *
 * ⚠ TIER, THEN SCOPE, THEN ANYTHING ELSE. Every change asks for the admin tier (the routes ask for a
 * fleet administrator) and finds the host in the token's scope before a service is called, so a
 * host of another scope answers HOST_NOT_FOUND whatever else was wrong with the call.
 */
export class ApiHostSetupTools implements PdmuxHostSetupGateway {
  constructor(
    private readonly caller: { scope: string; userId: string; tier: PdmuxTier; granter: () => CredentialGranter },
    private readonly deps: {
      hosts: HostsService;
      hostServices: HostServicesService;
      enrollments: AgentEnrollmentsService;
      setup: FleetHostSetupDeps | null;
      vm: FleetVmTools | null;
      audit: (entry: AuditEntry) => void;
    },
  ) {}

  async exposures(hostId: string): Promise<unknown> {
    await this.reach(hostId);
    return this.setup.cloudflare.listForHost(this.scope, hostId);
  }

  async gitRoots(hostId: string): Promise<unknown> {
    await this.reach(hostId);
    return this.setup.gitRoots.list(this.scope, hostId);
  }

  async serviceCreate(hostId: string, input: HostServiceInput): Promise<unknown> {
    await this.administer(hostId);
    const created = await this.deps.hostServices.create(this.scope, hostId, dto(CreateHostServiceDto, input));
    this.deps.audit({ tool: "host_service_create", target: { type: "host-service", id: created.id, label: created.label }, metadata: { hostId } });
    return created;
  }

  async serviceUpdate(hostId: string, serviceId: string, patch: HostServiceInput): Promise<unknown> {
    await this.administer(hostId);
    const saved = await this.deps.hostServices.update(this.scope, hostId, serviceId, dto(UpdateHostServiceDto, patch));
    this.deps.audit({ tool: "host_service_update", target: { type: "host-service", id: saved.id, label: saved.label }, metadata: { hostId, fields: Object.keys(patch) } });
    return saved;
  }

  async serviceDeletePlan(hostId: string, serviceId: string): Promise<DestroyPlan> {
    await this.administer(hostId);
    const service = await this.deps.hostServices.get(this.scope, hostId, serviceId);
    const exposures = await this.setup.cloudflare.listForHost(this.scope, hostId);
    const exposure = exposures.find((entry) => entry.serviceId === service.id);
    this.deps.audit({ tool: "host_service_delete", target: { type: "host-service", id: service.id, label: service.label }, metadata: { hostId, ...PLANNED } });
    return {
      willDestroy: [
        { type: "host-service", id: service.id, label: service.label },
        ...(exposure ? exposureItems(exposure, exposures.length === 1) : []),
      ],
      reversible: false,
      retryWith: { hostId, serviceId, confirm: true },
    };
  }

  async serviceDelete(hostId: string, serviceId: string): Promise<unknown> {
    await this.administer(hostId);
    // The service takes its public hostname with it first, and stays when that cannot be done.
    const removed = await this.deps.hostServices.remove(this.scope, hostId, serviceId);
    this.deps.audit({ tool: "host_service_delete", target: { type: "host-service", id: removed.id, label: removed.label }, metadata: { hostId, ...CONFIRMED } });
    return removed;
  }

  async serviceReorder(hostId: string, serviceIds: string[]): Promise<unknown> {
    await this.administer(hostId);
    const { ids } = dto(ReorderHostServicesDto, { ids: serviceIds });
    const ordered = await this.deps.hostServices.reorder(this.scope, hostId, ids);
    this.deps.audit({ tool: "host_service_reorder", target: { type: "host", id: hostId }, metadata: { order: ordered.map((service) => service.id) } });
    return ordered;
  }

  async exposureCreatePlan(hostId: string, serviceId: string, input: ExposureInput): Promise<DestroyPlan | null> {
    await this.administer(hostId);
    const service = await this.deps.hostServices.get(this.scope, hostId, serviceId);
    const body = dto(CreateServiceExposureDto, input);
    if (body.mode !== "public") return null;
    const exposures = await this.setup.cloudflare.listForHost(this.scope, hostId);
    if (exposures.some((entry) => entry.serviceId === service.id)) {
      throw new AppException("SERVICE_ALREADY_EXPOSED", "The service already has an exposure", 409);
    }
    return this.publicPlan("host_exposure_create", service, body.hostname, { hostId, serviceId, ...input, confirm: true });
  }

  async exposureCreate(hostId: string, serviceId: string, input: ExposureInput, confirmed: boolean): Promise<unknown> {
    await this.administer(hostId);
    const body = dto(CreateServiceExposureDto, { ...input, confirmPublic: input.mode === "public" && confirmed });
    const made = await this.setup.cloudflare.createExposure(this.scope, hostId, serviceId, body);
    this.auditExposure("host_exposure_create", hostId, made, confirmed);
    return made;
  }

  async exposureUpdatePlan(hostId: string, serviceId: string, exposureId: string, input: ExposureInput): Promise<DestroyPlan | null> {
    await this.administer(hostId);
    const service = await this.deps.hostServices.get(this.scope, hostId, serviceId);
    await this.exposureOf(hostId, serviceId, exposureId);
    const body = dto(UpdateServiceExposureDto, input);
    if (body.mode !== "public") return null;
    return this.publicPlan("host_exposure_update", service, body.hostname, { hostId, serviceId, exposureId, ...input, confirm: true });
  }

  async exposureUpdate(hostId: string, serviceId: string, exposureId: string, input: ExposureInput, confirmed: boolean): Promise<unknown> {
    await this.administer(hostId);
    const body = dto(UpdateServiceExposureDto, { ...input, confirmPublic: input.mode === "public" && confirmed });
    const saved = await this.setup.cloudflare.updateExposure(this.scope, hostId, serviceId, exposureId, body);
    this.auditExposure("host_exposure_update", hostId, saved, confirmed);
    return saved;
  }

  async exposureDeletePlan(hostId: string, serviceId: string, exposureId: string): Promise<DestroyPlan> {
    await this.administer(hostId);
    const { exposure, last } = await this.exposureOf(hostId, serviceId, exposureId);
    this.deps.audit({ tool: "host_exposure_delete", target: { type: "service-exposure", id: exposure.id, label: exposure.hostname }, metadata: { hostId, ...PLANNED } });
    return {
      willDestroy: exposureItems(exposure, last),
      reversible: false,
      retryWith: { hostId, serviceId, exposureId, confirm: true },
    };
  }

  async exposureDelete(hostId: string, serviceId: string, exposureId: string): Promise<unknown> {
    await this.administer(hostId);
    const removed = await this.setup.cloudflare.removeExposure(this.scope, hostId, serviceId, exposureId);
    this.deps.audit({ tool: "host_exposure_delete", target: { type: "service-exposure", id: removed.id, label: removed.hostname }, metadata: { hostId, ...CONFIRMED } });
    return removed;
  }

  async gitRootAdd(hostId: string, input: GitRootInput): Promise<unknown> {
    await this.administer(hostId);
    const created = await this.setup.gitRoots.create(this.scope, hostId, dto(CreateHostGitRootDto, input));
    this.deps.audit({ tool: "host_git_root_add", target: { type: "host-git-root", id: created.id, label: created.path }, metadata: { hostId } });
    return created;
  }

  async gitRootUpdate(hostId: string, rootId: string, patch: GitRootInput): Promise<unknown> {
    await this.administer(hostId);
    const saved = await this.setup.gitRoots.update(this.scope, hostId, rootId, dto(UpdateHostGitRootDto, patch));
    this.deps.audit({ tool: "host_git_root_update", target: { type: "host-git-root", id: saved.id, label: saved.path }, metadata: { hostId, fields: Object.keys(patch) } });
    return saved;
  }

  async gitRootDeletePlan(hostId: string, rootId: string): Promise<DestroyPlan> {
    await this.administer(hostId);
    const root = await this.setup.gitRoots.get(this.scope, hostId, rootId);
    const last = (await this.setup.gitRoots.list(this.scope, hostId)).length === 1;
    this.deps.audit({ tool: "host_git_root_delete", target: { type: "host-git-root", id: root.id, label: root.path }, metadata: { hostId, ...PLANNED } });
    return {
      willDestroy: [{
        type: "host-git-root",
        id: root.id,
        label: root.path,
        note: last
          ? "the host's last folder of its own: it goes back to the fleet's list of folders"
          : "the agent stops searching it",
      }],
      reversible: false,
      retryWith: { hostId, rootId, confirm: true },
    };
  }

  async gitRootDelete(hostId: string, rootId: string): Promise<unknown> {
    await this.administer(hostId);
    const removed = await this.setup.gitRoots.remove(this.scope, hostId, rootId);
    this.deps.audit({ tool: "host_git_root_delete", target: { type: "host-git-root", id: removed.id, label: removed.path }, metadata: { hostId, ...CONFIRMED } });
    return removed;
  }

  async collect(hostId: string, what: CollectWhat): Promise<unknown> {
    const host = await this.administer(hostId);
    const result = await this.setup.collect(host.id, what);
    this.deps.audit({ tool: "host_collect", target: { type: "host", id: host.id, label: host.label }, metadata: { what } });
    return result;
  }

  async enrollmentRevokePlan(hostId: string): Promise<DestroyPlan | null> {
    const host = await this.administer(hostId);
    const live = await this.liveCode(hostId);
    if (!live) return null;
    this.deps.audit({ tool: "host_enrollment_revoke", target: { type: "host", id: host.id, label: host.label }, metadata: { enrollmentId: live.id, ...PLANNED } });
    return {
      willDestroy: [{
        type: "enrollment-code",
        id: live.id,
        note: `can be used until ${live.expiresAt}; an install command that holds it stops working`,
      }],
      reversible: false,
      retryWith: { hostId, enrollmentId: live.id, confirm: true },
    };
  }

  async enrollmentRevoke(hostId: string, enrollmentId: string): Promise<unknown> {
    const host = await this.administer(hostId);
    const revoked = await this.deps.enrollments.revoke(this.scope, hostId, enrollmentId);
    this.deps.audit({ tool: "host_enrollment_revoke", target: { type: "host", id: host.id, label: host.label }, metadata: { enrollmentId: revoked.id, ...CONFIRMED } });
    return {
      revoked: true,
      enrollmentId: revoked.id,
      revokedAt: revoked.revokedAt,
      ...(revoked.consumedAt ? { note: "This code had already been used: the agent that used it keeps its token." } : {}),
    };
  }

  async hostReorder(hostIds: string[]): Promise<unknown> {
    this.assertAdmin();
    const { ids } = dto(ReorderHostsDto, { ids: hostIds });
    const hosts = await this.deps.hosts.reorder(this.scope, ids);
    this.deps.audit({ tool: "host_reorder", target: { type: "host" }, metadata: { order: hosts.map((host) => host.id) } });
    return { hosts: hosts.map((host) => ({ id: host.id, label: host.label })) };
  }

  async hostIconSet(hostId: string, input: HostIconInput): Promise<unknown> {
    await this.administer(hostId);
    const saved = await this.deps.hosts.update(this.scope, hostId, dto(HostIconDto, input));
    // Never the image: neither the answer nor the audit log has a use for its bytes.
    const icon = { iconMode: saved.iconMode, iconKey: saved.iconKey };
    this.deps.audit({ tool: "host_icon_set", target: { type: "host", id: saved.id, label: saved.label }, metadata: icon });
    return { hostId: saved.id, label: saved.label, ...icon };
  }

  async vmLink(hostId: string, input: VmLinkInput): Promise<unknown> {
    const host = await this.administer(hostId);
    const linked = await this.vm.link(this.scope, hostId, dto(LinkHostVmDto, input));
    this.deps.audit({ tool: "vm_link", target: { type: "host", id: host.id, label: linked.name }, metadata: { location: linked.location, externalId: linked.externalId } });
    return linked;
  }

  async vmUnlinkPlan(hostId: string): Promise<DestroyPlan> {
    await this.administer(hostId);
    const plan = await this.vm.unlinkPlan(this.scope, hostId);
    this.deps.audit({ tool: "vm_unlink", target: { type: "host", id: hostId }, metadata: PLANNED });
    return plan;
  }

  async vmUnlink(hostId: string): Promise<unknown> {
    await this.administer(hostId);
    const unlinked = await this.vm.unlink(this.scope, hostId);
    this.deps.audit({ tool: "vm_unlink", target: { type: "host", id: hostId, label: unlinked.name }, metadata: CONFIRMED });
    return unlinked;
  }

  async vmEnrollPlan(hostId: string): Promise<DestroyPlan> {
    await this.administer(hostId);
    const { granter, effects, shown } = listening(this.caller.granter());
    const plan = await this.vm.enrollPlan(this.scope, hostId, { ...this.actor, granter });
    const live = await this.liveCode(hostId);
    this.deps.audit({ tool: "vm_enroll", target: { type: "host", id: hostId }, metadata: { ...effectsAudit(effects, granter.used), ...PLANNED } });
    const willDestroy = [...plan.willDestroy, ...credentialItems(effects)];
    const retryWith = { ...plan.retryWith, ...(effects.length > 0 ? { shown: shown({ tool: "vm_enroll", args: { hostId } }) } : {}) };
    if (!live) return { ...plan, willDestroy, retryWith };
    return {
      ...plan,
      retryWith,
      willDestroy: [...willDestroy, { type: "enrollment-code", id: live.id, note: "the code that can be used now stops working: a new one is made" }],
    };
  }

  async vmEnroll(hostId: string, shown?: string): Promise<unknown> {
    await this.administer(hostId);
    const granter = expecting(this.caller.granter(), { tool: "vm_enroll", args: { hostId } }, shown);
    const accepted = await this.vm.enroll(this.scope, hostId, { ...this.actor, granter });
    this.deps.audit({ tool: "vm_enroll", target: { type: "host", id: hostId, label: accepted.name }, metadata: { ...CONFIRMED, ...(granter.used ? permissionAudit(granter.used) : {}) } });
    return accepted;
  }

  private get scope(): string {
    return this.caller.scope;
  }

  /** ⚠ No `granter` here: only what may hand a credential to a host adds one (`vmEnroll`). */
  private get actor(): { id: string; name: string } {
    return { id: this.caller.userId, name: "MCP" };
  }

  private get setup(): FleetHostSetupDeps {
    const setup = this.deps.setup;
    if (!setup) throw Object.assign(new Error("This pdmux server cannot change host settings here"), { code: "HOST_SETUP_UNAVAILABLE" });
    return setup;
  }

  private get vm(): FleetVmTools {
    const vm = this.deps.vm;
    if (!vm) throw Object.assign(new Error("This pdmux server has no VM providers"), { code: "VM_PROVIDERS_UNAVAILABLE" });
    return vm;
  }

  private assertAdmin(): void {
    if (this.caller.tier !== "admin") {
      throw Object.assign(new Error("This token cannot change the settings of hosts"), { code: "MCP_TIER_INSUFFICIENT" });
    }
  }

  private reach(hostId: string): Promise<Host> {
    return this.deps.hosts.get(this.scope, hostId);
  }

  private async administer(hostId: string): Promise<Host> {
    this.assertAdmin();
    return this.reach(hostId);
  }

  private async liveCode(hostId: string): Promise<{ id: string; expiresAt: string } | null> {
    const newest = await this.deps.enrollments.current(this.scope, hostId);
    return newest?.status === "live" ? newest : null;
  }

  /** The service's exposure by its id, and whether it is the only one the host has. */
  private async exposureOf(hostId: string, serviceId: string, exposureId: string): Promise<{ exposure: ServiceExposureView; last: boolean }> {
    const exposures = await this.setup.cloudflare.listForHost(this.scope, hostId);
    const exposure = exposures.find((entry) => entry.id === exposureId && entry.serviceId === serviceId);
    if (!exposure) throw new AppException("SERVICE_EXPOSURE_NOT_FOUND", "Service exposure not found", 404);
    return { exposure, last: exposures.length === 1 };
  }

  private publicPlan(tool: string, service: { id: string; label: string; port: number }, hostname: string, retryWith: Record<string, unknown>): DestroyPlan {
    this.deps.audit({ tool, target: { type: "host-service", id: service.id, label: service.label }, metadata: { hostname, mode: "public", ...PLANNED } });
    return {
      willDestroy: [{
        type: "public-access",
        label: hostname,
        note: `anyone on the Internet can reach ${service.label} (port ${service.port}) there without signing in`,
      }],
      reversible: false,
      retryWith,
    };
  }

  private auditExposure(tool: string, hostId: string, exposure: ServiceExposureView, confirmed: boolean): void {
    this.deps.audit({
      tool,
      target: { type: "service-exposure", id: exposure.id, label: exposure.hostname },
      metadata: { hostId, mode: exposure.mode, originScheme: exposure.originScheme, dryRun: false, confirmed },
    });
  }
}
