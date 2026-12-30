import { createHash, X509Certificate } from "node:crypto";
import { sameAddress } from "@pdmux/core";
import { decryptSecret, encryptSecret } from "@podosoft/podokit-auth";
import { IsNull, LessThan, type EntityManager, type Repository } from "typeorm";
import { AppException } from "../common/app-exception";
import { rowLock } from "../database/row-lock";
import { assertStorable } from "../common/text-cut";
import { HostVm } from "./host-vm.entity";
import { ProxmoxDriver } from "./proxmox/proxmox.driver";
import { fetchWithin } from "./provider-reach";
import {
  PROVIDER_DEFAULTS,
  type VmCatalog,
  type VmDriverFactory,
  type VmProviderConfig,
  type VmProviderDefaults,
  type VmProviderDriver,
  type VmProviderKind,
  type VmRef,
} from "./vm-provider";
import { VmProvider } from "./vm-provider.entity";

/** What a screen may know about a provider. The credential is never in it. */
export interface VmProviderView {
  id: string;
  kind: VmProviderKind;
  name: string;
  baseUrl: string;
  tokenId: string;
  /** SHA-256 of the trusted CA, so a person can compare it with the one on the server. */
  caFingerprint: string | null;
  defaults: VmProviderConfig["defaults"];
  sleepRequiresTag: string | null;
  backupBeforeSleep: string | null;
  enrollUrl: string | null;
  lastTestedAt: string | null;
  lastErrorCode: string | null;
  machineCount: number;
  /** Whether an administrator confirmed where its machines come from and report to (`settingsKey`). */
  confirmed: boolean;
  /** What to send back as `confirms` to confirm the settings as they are shown here. */
  settingsKey: string;
}

export interface VmProviderInput {
  kind: VmProviderKind;
  /** Empty: named after the address's host. */
  name: string;
  baseUrl: string;
  tokenId: string;
  tokenSecret: string;
  caCertificate: string | null;
  defaultNode: string | null;
  defaultTemplate: VmRef | null;
  defaultStorage: string | null;
  defaultPool: string | null;
  vmidMin: number;
  vmidMax: number;
  defaultCores: number;
  defaultMemoryMb: number;
  defaultDiskGb: number | null;
  fullClone: boolean;
  sleepRequiresTag: string | null;
  backupBeforeSleep: string | null;
  enrollUrl: string | null;
}

/** A platform pdmux can connect to, with what a new connection starts from. */
export interface VmProviderKindView {
  kind: VmProviderKind;
  defaults: VmProviderDefaults;
}

export function providerKinds(): VmProviderKindView[] {
  return (Object.keys(PROVIDER_DEFAULTS) as VmProviderKind[]).map((kind) => ({ kind, defaults: PROVIDER_DEFAULTS[kind] }));
}

/** A provider name from its address: the host, as a name allows (`pve.example.com`, `192.0.2.10`). */
export function nameFromAddress(baseUrl: string): string {
  let host = "";
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    host = "";
  }
  const name = host.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 63);
  return name || "provider";
}

export const defaultDriverFactory: VmDriverFactory = (kind, config, secret, mayReachInside) => {
  if (kind === "proxmox") return ProxmoxDriver.create(config, secret, fetchWithin(mayReachInside) as typeof fetch);
  throw new AppException("VM_PROVIDER_KIND_UNSUPPORTED", "This provider kind is not supported", 400);
};

/** SHA-256 fingerprint of a PEM certificate, in the colon form Proxmox shows. */
export function certificateFingerprint(pem: string): string {
  try {
    return new X509Certificate(pem).fingerprint256;
  } catch {
    throw new AppException("VM_PROVIDER_CA_INVALID", "The CA certificate is not a readable PEM certificate", 400);
  }
}

/**
 * Whether two PEM texts are one, however their lines are broken. The whole text counts, not the fingerprint:
 * that is of the first certificate only, and every certificate in the text is trusted.
 */
function samePem(one: string | null, other: string | null): boolean {
  const text = (pem: string | null): string => (pem ?? "").replace(/\s+/g, "");
  return text(one) === text(other);
}

/** One word for the CA that is trusted, by the whole text (`samePem`); null for the system's. */
export function trustKey(pem: string | null): string | null {
  return pem ? createHash("sha256").update(pem.replace(/\s+/g, "")).digest("hex") : null;
}

function configOf(input: Omit<VmProviderInput, "tokenSecret">): VmProviderConfig {
  if (input.vmidMin > input.vmidMax) {
    throw new AppException("VM_PROVIDER_VMID_RANGE_INVALID", "The id range is empty", 400);
  }
  if (input.caCertificate) certificateFingerprint(input.caCertificate);
  return {
    baseUrl: input.baseUrl,
    tokenId: input.tokenId,
    caCertificate: input.caCertificate,
    defaults: {
      node: input.defaultNode,
      template: input.defaultTemplate,
      storage: input.defaultStorage,
      pool: input.defaultPool,
      vmidMin: input.vmidMin,
      vmidMax: input.vmidMax,
      cores: input.defaultCores,
      memoryMb: input.defaultMemoryMb,
      diskGb: input.defaultDiskGb,
      fullClone: input.fullClone,
    },
    sleepRequiresTag: input.sleepRequiresTag,
    backupBeforeSleep: input.backupBeforeSleep,
    enrollUrl: input.enrollUrl,
  };
}

function inputOf(row: VmProvider): VmProviderInput {
  const { config } = row;
  return {
    kind: row.kind,
    name: row.name,
    baseUrl: config.baseUrl,
    tokenId: config.tokenId,
    tokenSecret: "",
    caCertificate: config.caCertificate,
    defaultNode: config.defaults.node,
    defaultTemplate: config.defaults.template,
    defaultStorage: config.defaults.storage,
    defaultPool: config.defaults.pool,
    vmidMin: config.defaults.vmidMin,
    vmidMax: config.defaults.vmidMax,
    defaultCores: config.defaults.cores,
    defaultMemoryMb: config.defaults.memoryMb,
    defaultDiskGb: config.defaults.diskGb ?? null,
    fullClone: config.defaults.fullClone,
    sleepRequiresTag: config.sleepRequiresTag,
    backupBeforeSleep: config.backupBeforeSleep,
    enrollUrl: config.enrollUrl ?? null,
  };
}

/**
 * One word for the settings that decide which machine a new host becomes and to whom it gives its enrollment code: the
 * platform's address, its token and CA, the template, and the address the machine is told. The secret counts as it is
 * stored, so writing it again is a change.
 */
export function settingsKey({ kind, config, secret }: Pick<VmProvider, "kind" | "config" | "secret">): string {
  const { template } = config.defaults;
  return createHash("sha256")
    .update(JSON.stringify([kind, config.baseUrl, config.tokenId, config.caCertificate ?? null, template ? [template.node, template.vmid] : null, config.enrollUrl ?? null, secret]))
    .digest("hex");
}

/**
 * A machine that receives host credentials is made only through settings that a signed-in fleet administrator confirmed:
 * an API key may write them, and may not hand credentials to a machine (`fleet/credential-grant.ts`).
 */
export function isConfirmed(row: VmProvider): boolean {
  return row.confirmedSettings === settingsKey(row);
}

/** `hostId`: the existing machine that is refused; none for one that is still to be made. */
export function unconfirmed(row: VmProvider, hostId?: string): AppException {
  return new AppException("VM_PROVIDER_UNCONFIRMED", "This machine would receive credentials: a signed-in fleet administrator has to open the VM provider and save it first", 409, { provider: row.name, ...(hostId ? { hostId } : {}) });
}

function changedMeanwhile(): AppException {
  return new AppException("VM_PROVIDER_CHANGED", "The provider was changed meanwhile; open it again", 409);
}

/**
 * Fleet-scoped VM provider connections.
 *
 * A connection is saved only after its credentials reached the provider, so a typo in a token
 * is a refusal on the form and not a provider that fails on the first power change.
 */
export class VmProvidersService {
  constructor(
    private readonly providers: Repository<VmProvider>,
    private readonly machines: Repository<HostVm>,
    private readonly driverFactory: VmDriverFactory = defaultDriverFactory,
    /** Whether the providers of a scope may be inside the server's network (`provider-reach.ts`). ⚠ NOT SAYING IS NO. */
    private readonly reachesInside: (organizationId: string) => Promise<boolean> = async () => false,
  ) {}

  private reach(organizationId: string, kind: VmProviderKind, config: VmProviderConfig, secret: string): VmProviderDriver {
    return this.driverFactory(kind, config, secret, () => this.reachesInside(organizationId));
  }

  async list(organizationId: string): Promise<VmProviderView[]> {
    const rows = await this.providers.find({ where: { organizationId }, order: { name: "ASC" } });
    return Promise.all(rows.map((row) => this.view(row)));
  }

  async get(organizationId: string, id: string): Promise<VmProviderView> {
    return this.view(await this.row(organizationId, id));
  }

  /** `confirmed`: whoever may hand out credentials typed these settings. */
  async create(organizationId: string, input: VmProviderInput, confirmed = false): Promise<VmProviderView> {
    return this.view(await (await this.tried(organizationId, input, confirmed))(this.providers));
  }

  /** Refuses settings that `create` refuses. Sends nothing. */
  assertSettings(input: Omit<VmProviderInput, "tokenSecret">): void {
    assertStorable({ ...input });
    configOf(input);
  }

  /** Reaches the provider with what a new connection would have, and answers what makes it, through a repository of the caller's. */
  async tried(organizationId: string, input: VmProviderInput, confirmed = false): Promise<(rows: Repository<VmProvider>) => Promise<VmProvider>> {
    assertStorable({ ...input });
    const name = input.name || (await this.freeName(organizationId, nameFromAddress(input.baseUrl)));
    const assertFree = async (rows: Repository<VmProvider>): Promise<void> => {
      if (await rows.findOne({ where: { organizationId, name } })) {
        throw new AppException("VM_PROVIDER_NAME_TAKEN", "A provider with this name already exists", 409);
      }
    };
    await assertFree(this.providers);
    const config = configOf(input);
    await this.reach(organizationId, input.kind, config, input.tokenSecret).test();
    const written = { kind: input.kind, config, secret: encryptSecret(input.tokenSecret) };
    return async (rows) => {
      // Asking the provider took a while.
      await assertFree(rows);
      return rows.save(rows.create({
        organizationId,
        name,
        ...written,
        confirmedSettings: confirmed ? settingsKey(written) : null,
        lastTestedAt: new Date(),
        lastErrorCode: null,
        reconcileLeaseUntil: null,
      }));
    };
  }

  /**
   * Reaches the provider with another secret, and answers what stores that one and nothing else, within a transaction of
   * the caller's.
   *
   * ⚠ `judge` SAYS WHETHER THE SECRET WAS MEANT FOR THIS ROW, before it is sent and again over the row that is held: the
   * address may have changed. Its answer other than null ends it. Settings that a person had confirmed stay confirmed:
   * they are the same ones, and it is a signed-in person who entered the secret. Any others stay unconfirmed.
   */
  async triedSecret<Refusal>(
    organizationId: string, id: string, tokenSecret: string, judge: (row: VmProvider | null) => Refusal | null,
  ): Promise<(rows: Repository<VmProvider>) => Promise<Refusal | null>> {
    const read = await this.find(organizationId, id);
    const refused = judge(read);
    if (refused !== null || !read) return async () => refused;
    await this.reach(organizationId, read.kind, read.config, tokenSecret).test();
    const secret = encryptSecret(tokenSecret);
    return async (rows) => {
      const row = await rows.findOne({ where: { id, organizationId }, ...rowLock(rows.manager) });
      const moved = judge(row);
      if (moved !== null || !row) return moved;
      await rows.update({ id: row.id }, {
        secret,
        ...(isConfirmed(row) ? { confirmedSettings: settingsKey({ ...row, secret }) } : {}),
        lastTestedAt: new Date(),
        lastErrorCode: null,
      });
      return null;
    };
  }

  /** What a reconcile learned of reaching the provider, where `test` leaves its own result. */
  async noteError(row: VmProvider, code: string | null): Promise<void> {
    if (row.lastErrorCode !== code) await this.providers.update({ id: row.id }, { lastErrorCode: code, lastTestedAt: new Date() });
  }

  /** `within`: read in that transaction, which holds the row to its end. */
  find(organizationId: string, id: string, within?: EntityManager): Promise<VmProvider | null> {
    return (within?.getRepository(VmProvider) ?? this.providers).findOne({ where: { id, organizationId }, ...rowLock(within) });
  }

  named(organizationId: string, name: string): Promise<VmProvider | null> {
    return this.providers.findOne({ where: { organizationId, name } });
  }

  /**
   * A blank `tokenSecret` keeps the stored one: the screen never had it to send back.
   *
   * ⚠ ONLY AT THE SAME ADDRESS (`sameAddress`) AND WITH THE SAME CA, for a person as for a key. The CA says
   * which server may answer at the address. Another one of either needs the secret again, and is refused
   * before anything is sent.
   *
   * `confirms` is the `settingsKey` of the view that somebody who may hand out credentials had before them. It confirms
   * what is stored then, so it is refused when that is no longer what they saw: the patch does not name all of it.
   */
  async update(organizationId: string, id: string, patch: Partial<VmProviderInput>, confirms: string | null = null): Promise<VmProviderView> {
    assertStorable({ ...patch });
    const row = await this.row(organizationId, id);
    if (confirms !== null && confirms !== settingsKey(row)) {
      throw changedMeanwhile();
    }
    const merged: VmProviderInput = { ...inputOf(row), ...patch, kind: row.kind };
    if (merged.name !== row.name && await this.providers.findOne({ where: { organizationId, name: merged.name } })) {
      throw new AppException("VM_PROVIDER_NAME_TAKEN", "A provider with this name already exists", 409);
    }
    const read = row.secret;
    if (!patch.tokenSecret && !(sameAddress(row.config.baseUrl, merged.baseUrl) && samePem(row.config.caCertificate, merged.caCertificate))) {
      throw new AppException("VM_PROVIDER_SECRET_REQUIRED", "The address or the CA certificate changed: enter the token secret again", 400);
    }
    const secret = patch.tokenSecret ? patch.tokenSecret : decryptSecret(read);
    const config = configOf(merged);
    const reachChanged = config.baseUrl !== row.config.baseUrl || config.tokenId !== row.config.tokenId
      || config.caCertificate !== row.config.caCertificate || Boolean(patch.tokenSecret);
    if (reachChanged) await this.reach(organizationId, row.kind, config, secret).test();
    const written = { kind: row.kind, config, secret: patch.tokenSecret ? encryptSecret(patch.tokenSecret) : read };
    // ⚠ WRITTEN ONLY OVER THE SECRET THAT WAS READ. The provider was just asked, which takes a while, and
    // the address and the CA never change without a new secret: with the same secret stored, they are the same.
    const { affected } = await this.providers.update({ id: row.id, organizationId, secret: read }, {
      name: merged.name,
      config,
      secret: written.secret,
      ...(confirms !== null ? { confirmedSettings: settingsKey(written) } : {}),
      ...(reachChanged ? { lastTestedAt: new Date(), lastErrorCode: null } : {}),
    });
    if (!affected) throw changedMeanwhile();
    return this.get(organizationId, row.id);
  }

  /** The provider `remove` would delete now; refuses what it refuses, and changes nothing. */
  async removable(organizationId: string, id: string): Promise<VmProvider> {
    const row = await this.row(organizationId, id);
    if (await this.machines.count({ where: { providerId: row.id } }) > 0) {
      throw new AppException("VM_PROVIDER_IN_USE", "Machines are still linked to this provider", 409);
    }
    return row;
  }

  async remove(organizationId: string, id: string): Promise<{ id: string; name: string }> {
    const row = await this.removable(organizationId, id);
    await this.providers.delete({ id: row.id });
    return { id: row.id, name: row.name };
  }

  /** Reach the provider now and remember the answer for the settings screen. */
  async test(organizationId: string, id: string): Promise<VmProviderView> {
    const row = await this.row(organizationId, id);
    let lastErrorCode: string | null = null;
    try {
      await this.driver(row).test();
    } catch (error) {
      lastErrorCode = error instanceof AppException ? error.code : "VM_PROVIDER_UNAVAILABLE";
    }
    // The answer alone: the settings may have changed while the provider was asked.
    await this.providers.update({ id: row.id, organizationId }, { lastErrorCode, lastTestedAt: new Date() });
    return this.get(organizationId, row.id);
  }

  async discover(organizationId: string, id: string): Promise<VmCatalog> {
    return this.driver(await this.row(organizationId, id)).discover();
  }

  /** `base`, or `base-2`, `base-3` … — the first this scope does not use. */
  private async freeName(organizationId: string, base: string): Promise<string> {
    for (let suffix = 1; ; suffix++) {
      const name = suffix === 1 ? base : `${base.slice(0, 60)}-${suffix}`;
      if (!(await this.providers.findOne({ where: { organizationId, name } }))) return name;
    }
  }

  async row(organizationId: string, id: string): Promise<VmProvider> {
    const row = await this.providers.findOne({ where: { id, organizationId } });
    if (!row) throw new AppException("VM_PROVIDER_NOT_FOUND", "VM provider not found", 404);
    return row;
  }

  /** Every provider in every scope — the reconcile's list, never a request's. */
  allRows(): Promise<VmProvider[]> {
    return this.providers.find();
  }

  /**
   * Take this provider's reconcile for a while, if nobody holds it.
   *
   * Two API replicas would otherwise both read the provider every minute and both write what
   * they saw. A conditional write decides who does it; the lease runs out on its own, so a
   * replica that died does not keep it.
   */
  async claimLease(id: string, now: Date, until: Date): Promise<boolean> {
    const free = await this.providers.update({ id, reconcileLeaseUntil: IsNull() }, { reconcileLeaseUntil: until });
    if ((free.affected ?? 0) > 0) return true;
    const expired = await this.providers.update({ id, reconcileLeaseUntil: LessThan(now) }, { reconcileLeaseUntil: until });
    return (expired.affected ?? 0) > 0;
  }

  driver(row: VmProvider): VmProviderDriver {
    return this.reach(row.organizationId, row.kind, row.config, decryptSecret(row.secret));
  }

  private async view(row: VmProvider): Promise<VmProviderView> {
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      baseUrl: row.config.baseUrl,
      tokenId: row.config.tokenId,
      caFingerprint: row.config.caCertificate ? certificateFingerprint(row.config.caCertificate) : null,
      defaults: { ...row.config.defaults, diskGb: row.config.defaults.diskGb ?? null },
      sleepRequiresTag: row.config.sleepRequiresTag,
      backupBeforeSleep: row.config.backupBeforeSleep,
      enrollUrl: row.config.enrollUrl ?? null,
      lastTestedAt: row.lastTestedAt ? row.lastTestedAt.toISOString() : null,
      lastErrorCode: row.lastErrorCode,
      machineCount: await this.machines.count({ where: { providerId: row.id } }),
      confirmed: isConfirmed(row),
      settingsKey: settingsKey(row),
    };
  }
}
