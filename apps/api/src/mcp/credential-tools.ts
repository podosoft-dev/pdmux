import { type CredentialAssignInput, CREDENTIAL_PLAN_CHANGED, type DestroyItem, type DestroyPlan, type PdmuxCredentialGateway } from "@pdmux/mcp";

import { AppException } from "../common/app-exception";
import { CREDENTIALS_NEED_PERSON, type CredentialEffect, type CredentialGranter, planKey } from "../fleet/credential-grant";
import type { HostCredentialsService } from "../host-credentials/host-credentials.service";
import type { HostsService } from "../hosts/hosts.service";
import { type HeldPermission, type KeyPermission, permissionAudit, type PermissionRefusal } from "../key-permissions/key-permissions.service";

export type FleetCredentialTools = Pick<HostCredentialsService, "list" | "onHost" | "preview" | "update" | "remove" | "apply">;

/** The same granter, with an ear for what a write would change. */
function withShown(granter: CredentialGranter, shown: NonNullable<CredentialGranter["shown"]>): CredentialGranter {
  return {
    mayGrant: (organizationId) => granter.mayGrant(organizationId),
    ...(granter.permit ? { permit: granter.permit } : {}),
    get used() { return granter.used ?? null; },
    shown,
  };
}

/** What a tool was asked to do: with it a plan is good for this call alone. `args` are those of its `retryWith`. */
export interface AskedTool {
  tool: string;
  args: object;
}

/** For a plan: `effects` has what it was told, and `shown` is the word for it that `retryWith` carries. */
export function listening(granter: CredentialGranter): { granter: CredentialGranter; effects: CredentialEffect[]; shown: (asked: AskedTool) => string } {
  const effects: CredentialEffect[] = [];
  let from: unknown = null;
  return {
    effects,
    granter: withShown(granter, (told, now) => { effects.push(...told); from = now; }),
    shown: ({ tool, args }) => planKey(tool, args, effects, from),
  };
}

/**
 * For the act: refuses what is not what the plan showed (`shown`, from its `retryWith`). Without one, whatever moves a
 * credential is refused, and with `always` everything.
 */
export function expecting(granter: CredentialGranter, { tool, args }: AskedTool, shown: string | undefined, always = false): CredentialGranter {
  return withShown(granter, (effects, now) => {
    if (shown === undefined && effects.length === 0 && !always) return;
    if (shown !== planKey(tool, args, effects, now)) {
      throw new AppException(CREDENTIAL_PLAN_CHANGED, "This is not what was shown, or nothing was shown. Nothing was done: call again without confirm and shown", 409);
    }
  });
}

const NOTES: Record<CredentialEffect["change"], (name: string) => string> = {
  receives: (name) => `receives the credential ${name}: whoever can use this host can read it`,
  loses: (name) => `loses the credential ${name}`,
  clashes: (name) => `the credential ${name} clashes there with another one for the same place, so neither is sent anew`,
  replaces: (name) => `the credential ${name} may from now on overwrite a file that is already there`,
  again: (name) => `is sent the credential ${name} once more`,
};

/** One line for each host and credential. `named` false: for a key that may not know what credentials there are. */
export function credentialItems(effects: readonly CredentialEffect[], { named = true, host = "" } = {}): DestroyItem[] {
  if (named) return effects.map(({ change, hostId, label, name }) => ({ type: "host-credential", ...(hostId ? { id: hostId } : {}), label: label || host, note: NOTES[change](JSON.stringify(name)) }));
  const hosts = new Map(effects.map(({ hostId, label }) => [hostId, label || host]));
  return [...hosts].map(([hostId, label]) => ({ type: "host-credential", ...(hostId ? { id: hostId } : {}), label, note: "loses or changes stored credentials that its tags give it. Which ones is told only to a key with the extra permission hosts:credentials" }));
}

/**
 * What an audit row keeps of a plan: which credential on which host, and the permission it took, if any. `named` false:
 * for a key that may not know what credentials there are, for it may read the audit log.
 */
export function effectsAudit(effects: readonly CredentialEffect[], used?: HeldPermission | null, named = true): Record<string, unknown> {
  const credentials = named ? effects.map(({ change, hostId, name }) => ({ change, hostId, name })) : [...new Set(effects.map(({ hostId }) => hostId))].map((hostId) => ({ hostId }));
  return {
    ...(effects.length === 0 ? {} : { credentials }),
    ...(used ? permissionAudit(used) : {}),
  };
}

export interface CredentialToolDeps {
  scope: string;
  credentials: FleetCredentialTools | null;
  hosts: Pick<HostsService, "get">;
  granter: () => CredentialGranter;
  permitted: (permission: KeyPermission, refusal: PermissionRefusal) => Promise<HeldPermission>;
  audit: (entry: { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> }) => void;
}

/** A call's arguments as its plan repeats them: the id as it is stored, and nothing that was not given. */
function argsOf({ credentialId, ...rest }: { credentialId: string } & Record<string, unknown>): Record<string, unknown> {
  return { credentialId: credentialId.toLowerCase(), ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) };
}

/** Stops a change once its effects are known: what a plan is. */
class OnlyAsked extends Error {}

/** The host credential routes as tools: the same service, permission and refusals. A value has no way in or out. */
export class ApiCredentialTools implements PdmuxCredentialGateway {
  constructor(private readonly deps: CredentialToolDeps) {}

  private async asking(): Promise<{ credentials: FleetCredentialTools; used: HeldPermission }> {
    const used = await this.deps.permitted("hosts:credentials", CREDENTIALS_NEED_PERSON);
    if (!this.deps.credentials) throw new AppException("CREDENTIALS_UNAVAILABLE", "The desktop app has no host credentials", 404);
    return { credentials: this.deps.credentials, used };
  }

  /** What a change would do, by the change itself: it is stopped where it says so, before anything is written. */
  private async planOf(work: (granter: CredentialGranter) => Promise<unknown>): Promise<Pick<ReturnType<typeof listening>, "effects" | "shown">> {
    const stop = new OnlyAsked();
    const { granter, effects, shown } = listening(this.deps.granter());
    await work(withShown(granter, (told, now) => { granter.shown?.(told, now); throw stop; })).catch((error: unknown) => { if (error !== stop) throw error; });
    return { effects, shown };
  }

  /** ⚠ `always`: a credential on no host yet is as good as sent to the next one that gets its tag. */
  private expecting(tool: string, args: object, shown: string | undefined): CredentialGranter {
    return expecting(this.deps.granter(), { tool, args }, shown, true);
  }

  private async stored(credentials: FleetCredentialTools, id: string) {
    const list = await credentials.list(this.deps.scope);
    const one = [...list.credentials, ...list.withdrawing].find((entry) => entry.id === id.toLowerCase());
    if (!one) throw new AppException("CREDENTIAL_NOT_FOUND", "Credential not found", 404);
    return one;
  }

  private planned(tool: string, used: HeldPermission, { id, name }: { id: string; name: string }, { effects, shown }: Awaited<ReturnType<ApiCredentialTools["planOf"]>>, about: DestroyItem[], reversible: boolean, args: Record<string, unknown>): DestroyPlan {
    this.deps.audit({ tool, target: { type: "host-credential", id, label: name }, metadata: { ...effectsAudit(effects), dryRun: true, confirmed: false, ...permissionAudit(used) } });
    return { willDestroy: [...about, ...credentialItems(effects)], reversible, retryWith: { ...args, confirm: true, shown: shown({ tool, args }) } };
  }

  async list(): Promise<unknown> {
    const { credentials } = await this.asking();
    return credentials.list(this.deps.scope);
  }

  async onHost(hostId: string): Promise<unknown> {
    const { credentials } = await this.asking();
    const host = await this.deps.hosts.get(this.deps.scope, hostId);
    return credentials.onHost(this.deps.scope, host.id);
  }

  async preview({ credentialId, targets }: Pick<CredentialAssignInput, "credentialId" | "targets">): Promise<unknown> {
    const { credentials } = await this.asking();
    return credentials.preview(this.deps.scope, { id: credentialId, targets });
  }

  async updatePlan({ credentialId, ...asked }: CredentialAssignInput): Promise<DestroyPlan> {
    const { credentials, used } = await this.asking();
    const plan = await this.planOf((granter) => credentials.update(this.deps.scope, credentialId, asked, granter));
    const one = await this.stored(credentials, credentialId);
    const now = "targets" in one ? one.targets : [];
    return this.planned("credential_update", used, one, plan, [
      { type: "credential-targets", id: one.id, label: one.name, note: `${JSON.stringify(now)} is replaced by ${JSON.stringify(asked.targets)}` },
      ...asked.targets.flatMap((target) => ("tag" in target ? [{ type: "tag", label: target.tag, note: `hosts that get this tag later receive ${JSON.stringify(one.name)} too, also after the key's permission has ended` }] : [])),
    ], true, argsOf({ credentialId, ...asked }));
  }

  async update({ credentialId, ...asked }: CredentialAssignInput, shown?: string): Promise<unknown> {
    const { credentials, used } = await this.asking();
    const view = await credentials.update(this.deps.scope, credentialId, asked, this.expecting("credential_update", argsOf({ credentialId, ...asked }), shown));
    this.deps.audit({
      tool: "credential_update", target: { type: "host-credential", id: view.id, label: view.name },
      metadata: { targets: view.targets, hosts: view.hosts.map(({ hostId }) => hostId), revision: view.revision, confirmed: true, ...permissionAudit(used) },
    });
    return view;
  }

  async deletePlan(credentialId: string): Promise<DestroyPlan> {
    const { credentials, used } = await this.asking();
    const plan = await this.planOf((granter) => credentials.remove(this.deps.scope, credentialId, granter));
    const one = await this.stored(credentials, credentialId);
    return this.planned("credential_delete", used, one, plan, [{ type: "credential", id: one.id, label: one.name, note: "deleted. Its value cannot be read back: only a person who has it can make it again" }], false, argsOf({ credentialId }));
  }

  async delete(credentialId: string, shown?: string): Promise<unknown> {
    const { credentials, used } = await this.asking();
    const removed = await credentials.remove(this.deps.scope, credentialId, this.expecting("credential_delete", argsOf({ credentialId }), shown));
    this.deps.audit({
      tool: "credential_delete", target: { type: "host-credential", id: removed.id, label: removed.name },
      metadata: { targets: removed.targets, hosts: removed.hosts.map(({ hostId }) => hostId), confirmed: true, ...permissionAudit(used) },
    });
    return { id: removed.id, name: removed.name };
  }

  async applyPlan(credentialId: string, hostId?: string): Promise<DestroyPlan> {
    const { credentials, used } = await this.asking();
    const plan = await this.planOf((granter) => credentials.apply(this.deps.scope, credentialId, hostId, granter));
    const one = await this.stored(credentials, credentialId);
    return this.planned("credential_apply", used, one, plan, plan.effects.length === 0 ? [{ type: "credential", id: one.id, label: one.name, note: "is on no host, so nothing is sent" }] : [], true, argsOf({ credentialId, hostId }));
  }

  async apply(credentialId: string, hostId?: string, shown?: string): Promise<unknown> {
    const { credentials, used } = await this.asking();
    const result = await credentials.apply(this.deps.scope, credentialId, hostId, this.expecting("credential_apply", argsOf({ credentialId, hostId }), shown));
    this.deps.audit({
      tool: "credential_apply", target: { type: "host-credential", id: result.id, label: result.name },
      metadata: { hosts: result.hosts.map((host) => host.hostId), confirmed: true, ...permissionAudit(used) },
    });
    return result;
  }
}
