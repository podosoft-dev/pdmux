import { sameAddress, secretHeaderValue, type SecretItemAction, type VmProviderDetail } from "@pdmux/core";
import type { EntityManager } from "typeorm";
import { z } from "zod";

import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { VmProviderDto } from "../vm/dto/vm.dto";
import { VmProvider } from "../vm/vm-provider.entity";
import { providerInput } from "../vm/vm.http";
import { certificateFingerprint, isConfirmed, trustKey, type VmProviderInput, type VmProvidersService } from "../vm/vm-providers.service";
import type { SecretRequest } from "./secret-request.entity";
import { secretValueInvalid, type AskedPlace, type PlaceNow, type SecretAsk, type SecretRequestPlace, type WrittenPlace } from "./secret-request-place";

/** The longest token secret, as the settings page takes it (`VmProviderDto`). */
const MAX_SECRET = 512;
const FIELD = "tokenSecret";

/** What may be said of a new provider: every setting of the settings page but the secret. */
const SETTINGS = [
  "baseUrl", "tokenId", "caCertificate", "defaultNode", "defaultTemplateNode", "defaultTemplateVmid", "defaultStorage", "defaultPool", "vmidMin", "vmidMax",
  "defaultCores", "defaultMemoryMb", "defaultDiskGb", "fullClone", "sleepRequiresTag", "backupBeforeSleep", "enrollUrl",
] as const satisfies readonly (keyof VmProviderDto)[];

type OpenInput = Omit<VmProviderInput, "tokenSecret">;
const stored = z.discriminatedUnion("action", [
  // Judged when it was asked for, and by the service again when it is stored.
  z.object({ action: z.literal("create"), provider: z.custom<OpenInput>((value) => typeof value === "object" && value !== null) }),
  z.object({ action: z.literal("replace"), tokenId: z.string(), trust: z.string().nullable() }),
]);
type Stored = z.infer<typeof stored>;

const refuse = (message: string, code = "VALIDATION_ERROR", status = 400): AppException => new AppException(code, message, status);

/**
 * The API token secret of a VM provider: of one that is there, or of one that the value makes.
 *
 * ⚠ THE SECRET IS TRIED AT THE ADDRESS BEFORE IT IS STORED, as on the settings page, and only then: nothing is sent before
 * the person saved. A refusal of the provider's leaves the request waiting, so that the person can correct the value.
 */
export class VmProviderPlace implements SecretRequestPlace {
  readonly kind = "vm-provider";

  constructor(private readonly find: () => VmProvidersService | null) {}

  private get providers(): VmProvidersService {
    const providers = this.find();
    if (!providers) throw refuse("This server has no VM providers", "VM_UNAVAILABLE", 503);
    return providers;
  }

  async ask(organizationId: string, { target, settings }: SecretAsk): Promise<AskedPlace> {
    const name = target?.trim() ?? "";
    const names = Object.keys(settings);
    if (name === "" || !names.every((key) => (SETTINGS as readonly string[]).includes(key))) {
      throw refuse(`vm-provider takes target, the provider's name, and settings with nothing for one that is there, or for a new one ${SETTINGS.join(", ")}. The token's secret is entered by the person, never sent here`);
    }
    const row = await this.providers.named(organizationId, name);
    if (names.length === 0) {
      if (!row) throw refuse("VM provider not found. To make one, say its baseUrl and tokenId", "VM_PROVIDER_NOT_FOUND", 404);
      const { config } = row;
      return {
        slot: row.id, target: { type: "vm-provider", id: row.id, name: row.name }, address: config.baseUrl, addressCheck: "unknown", replaces: true,
        settings: { action: "replace", tokenId: config.tokenId, trust: trustKey(config.caCertificate) } satisfies Stored,
      };
    }
    if (row) throw refuse("A provider with this name already exists. To replace its secret, leave settings empty", "VM_PROVIDER_NAME_TAKEN", 409);
    const { caCertificate } = settings;
    // The certificate is shown and kept as text, and a file may hold its private key too.
    if (typeof caCertificate === "string" && caCertificate.replace(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]*-----END CERTIFICATE-----/g, "").trim() !== "") {
      throw refuse("caCertificate has CERTIFICATE blocks and nothing else, a private key above all");
    }
    // ⚠ EVERY CERTIFICATE IN THE TEXT IS TRUSTED, and the page shows the person one fingerprint.
    if (typeof caCertificate === "string" && caCertificate.split("-----BEGIN CERTIFICATE-----").length > 2) {
      throw refuse("caCertificate has one certificate: each one in it would be trusted, and the person is shown the fingerprint of one. Send the certificate of the CA that signed the provider's own", "VM_PROVIDER_CA_SINGLE");
    }
    const { tokenSecret: _none, ...provider } = providerInput(dto(VmProviderDto, { ...settings, kind: "proxmox", name, [FIELD]: "-" }));
    this.providers.assertSettings(provider);
    return {
      slot: `new ${name}`, target: { type: "vm-provider", id: null, name }, address: provider.baseUrl, addressCheck: "unknown", replaces: false,
      settings: { action: "create", provider } satisfies Stored,
    };
  }

  async look(request: SecretRequest, within?: EntityManager): Promise<PlaceNow> {
    const wanted = stored.parse(request.settings);
    const fields = [{ name: FIELD, maxLength: MAX_SECRET }];
    const detail = (action: SecretItemAction, provider: VmProviderDetail["provider"], confirmed = false): VmProviderDetail => ({ kind: this.kind, action, confirmed, provider });
    if (wanted.action === "create") {
      return { state: "waiting", addressCheck: "unknown", replaces: false, fields, detail: detail("create", ofInput(wanted.provider)) };
    }
    const row = request.targetId ? await this.providers.find(request.organizationId, request.targetId, within) : null;
    return {
      state: stateOf(request, wanted, row), addressCheck: "unknown", replaces: row !== null, fields,
      detail: detail("replace", row && ofRow(row), row !== null && isConfirmed(row)),
    };
  }

  async take(request: SecretRequest, values: Readonly<Record<string, string>>): Promise<(manager: EntityManager) => Promise<WrittenPlace>> {
    const wanted = stored.parse(request.settings);
    const read = secretHeaderValue(values[FIELD] ?? "", "raw", MAX_SECRET);
    if (!read.ok) throw secretValueInvalid(FIELD, read.problem);
    if (wanted.action === "create") {
      const write = await this.providers.tried(request.organizationId, { ...wanted.provider, tokenSecret: read.value });
      return async (manager) => ({ state: "stored", replaced: false, targetId: (await write(manager.getRepository(VmProvider))).id });
    }
    const judge = (row: VmProvider | null): Exclude<PlaceNow["state"], "waiting"> | null => {
      const state = stateOf(request, wanted, row);
      return state === "waiting" ? null : state;
    };
    const write = await this.providers.triedSecret(request.organizationId, request.targetId ?? "", read.value, judge);
    return async (manager) => {
      const state = await write(manager.getRepository(VmProvider));
      return state ? { state } : { state: "stored", replaced: true };
    };
  }
}

/** ⚠ THE CA AND THE TOKEN'S ID COUNT LIKE THE ADDRESS: which server may answer there, and whose secret this is. */
function stateOf(request: SecretRequest, wanted: Extract<Stored, { action: "replace" }>, row: VmProvider | null): PlaceNow["state"] {
  if (!row) return "target-gone";
  const { baseUrl, tokenId, caCertificate } = row.config;
  return sameAddress(baseUrl, request.address ?? "") && tokenId === wanted.tokenId && trustKey(caCertificate) === wanted.trust ? "waiting" : "address-changed";
}

function ofInput(input: OpenInput): VmProviderDetail["provider"] {
  return {
    platform: input.kind, tokenId: input.tokenId, caFingerprint: input.caCertificate ? certificateFingerprint(input.caCertificate) : null, enrollUrl: input.enrollUrl,
    defaults: {
      node: input.defaultNode, template: input.defaultTemplate, storage: input.defaultStorage, pool: input.defaultPool, vmidMin: input.vmidMin, vmidMax: input.vmidMax,
      cores: input.defaultCores, memoryMb: input.defaultMemoryMb, diskGb: input.defaultDiskGb, fullClone: input.fullClone,
    },
    sleepRequiresTag: input.sleepRequiresTag, backupBeforeSleep: input.backupBeforeSleep,
  };
}

function ofRow({ kind, config }: VmProvider): VmProviderDetail["provider"] {
  return {
    platform: kind, tokenId: config.tokenId, caFingerprint: config.caCertificate ? certificateFingerprint(config.caCertificate) : null, enrollUrl: config.enrollUrl ?? null,
    defaults: { ...config.defaults, diskGb: config.defaults.diskGb ?? null }, sleepRequiresTag: config.sleepRequiresTag, backupBeforeSleep: config.backupBeforeSleep,
  };
}
