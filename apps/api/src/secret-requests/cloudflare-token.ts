import { secretHeaderValue, type SecretRequestChoices } from "@pdmux/core";
import type { EntityManager } from "typeorm";

import { AppException } from "../common/app-exception";
import { CLOUDFLARE_API } from "../integrations/cloudflare.client";
import type { CloudflareService } from "../integrations/cloudflare.service";
import { HOSTNAME } from "../integrations/dto/cloudflare.dto";
import type { SecretRequest } from "./secret-request.entity";
import { secretValueInvalid, type AskedPlace, type PlaceNow, type SecretAsk, type SecretRequestPlace, type WrittenPlace } from "./secret-request-place";

const TOKEN = "apiToken";
/** As the settings page's body has them. */
const FIELDS = [{ name: TOKEN, maxLength: 4_096 }, { name: "zoneId", maxLength: 128 }, { name: "baseDomain", maxLength: 253 }, { name: "accessPolicyId", maxLength: 128 }];

/** Text that a request header can carry: it is sent as `Bearer` to Cloudflare. */
function tokenOf(entered: string | undefined): string {
  const read = secretHeaderValue(entered ?? "", "raw", 4_096);
  if (!read.ok) throw secretValueInvalid(TOKEN, read.problem);
  return read.value;
}

/** The organization's Cloudflare connection: its token, and what the person then picks with it. The AI chooses nothing. */
export class CloudflareTokenPlace implements SecretRequestPlace {
  readonly kind = "cloudflare-token";
  readonly choices = { from: TOKEN, of: (value: string): Promise<SecretRequestChoices> => this.cloudflare.discover(tokenOf(value)) };

  constructor(private readonly cloudflare: Pick<CloudflareService, "discover" | "judge" | "replaceable" | "find" | "putInPlaceOf">) {}

  async ask(organizationId: string, { target, settings }: SecretAsk): Promise<AskedPlace> {
    if (target !== undefined || Object.keys(settings).length > 0) {
      throw new AppException("VALIDATION_ERROR", "cloudflare-token takes neither target nor settings: the person enters the token and chooses the domain and the policy, never you", 400);
    }
    const current = await this.cloudflare.replaceable(organizationId);
    return {
      slot: "cloudflare", target: { type: "integration", id: current?.id ?? null, name: "cloudflare" },
      address: CLOUDFLARE_API, addressCheck: "official", replaces: current !== null, settings: {},
    };
  }

  async look(request: SecretRequest, within?: EntityManager): Promise<PlaceNow> {
    const current = await this.cloudflare.find(request.organizationId, within);
    const { zoneName, baseDomain, accessPolicyName } = current?.config ?? {};
    return {
      // ⚠ ONE THAT WAS CONNECTED OR DISCONNECTED SINCE is not what the person was asked about.
      state: (current?.id ?? null) !== request.targetId ? "target-gone" : request.address === CLOUDFLARE_API ? "waiting" : "address-changed",
      addressCheck: "official", replaces: current !== null, fields: FIELDS,
      detail: { kind: this.kind, connection: zoneName && baseDomain && accessPolicyName ? { zoneName, baseDomain, accessPolicyName } : null },
    };
  }

  async take(request: SecretRequest, values: Readonly<Record<string, string>>): Promise<(manager: EntityManager) => Promise<WrittenPlace>> {
    const { zoneId = "", baseDomain = "", accessPolicyId = "" } = values;
    const input = { apiToken: tokenOf(values[TOKEN]), zoneId: zoneId.trim(), baseDomain: baseDomain.trim().toLowerCase(), accessPolicyId: accessPolicyId.trim() };
    if (!HOSTNAME.test(input.baseDomain)) throw new AppException("CLOUDFLARE_DOMAIN_INVALID", "The base domain must belong to the selected zone", 400);
    const judged = await this.cloudflare.judge(input);
    return async (manager) => {
      const written = await this.cloudflare.putInPlaceOf(manager, request.organizationId, request.targetId, judged);
      if (!written) return { state: "target-gone" };
      return { state: "stored", replaced: request.targetId !== null, targetId: written.id, about: { zone: judged.config.zoneName, baseDomain: judged.config.baseDomain } };
    };
  }
}
