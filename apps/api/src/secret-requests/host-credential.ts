import { HOST_CREDENTIAL_KINDS, HOST_CREDENTIAL_LIMITS, hostCredentialValueProblem, type SecretValueProblem } from "@pdmux/core";
import type { EntityManager } from "typeorm";
import { z } from "zod";

import { AppException } from "../common/app-exception";
import { CREDENTIALS_NEED_PERSON } from "../fleet/credential-grant";
import type { AwaitedCredential, AwaitedPlan, HostCredentialsService } from "../host-credentials/host-credentials.service";
import type { SecretRequest } from "./secret-request.entity";
import { secretValueInvalid, type AskedPlace, type NeededPermission, type PlaceNow, type SecretAsk, type SecretRequestPlace, type WrittenPlace } from "./secret-request-place";

const FIELD = "value";
const FIELDS = [{ name: FIELD, maxLength: HOST_CREDENTIAL_LIMITS.valueBytes }];

const targets = z.array(z.union([z.strictObject({ tag: z.string().min(1).max(64) }), z.strictObject({ hostId: z.uuid() })])).max(HOST_CREDENTIAL_LIMITS.targets);
const credential = z.strictObject({ kind: z.enum(HOST_CREDENTIAL_KINDS), target: z.string().max(1_024), targets, replaceExisting: z.boolean().optional() });
const asked = z.strictObject({ credential: credential.optional() });
/** `hosts`: those it was assigned to when the AI asked. */
const stored = z.object({ credential: credential.required(), hosts: z.array(z.string()) });

const PROBLEMS: Readonly<Record<string, SecretValueProblem>> = {
  CREDENTIAL_VALUE_TOO_LONG: "too-long", CREDENTIAL_VALUE_INVALID: "characters", CREDENTIAL_VALUE_TOO_SHORT: "too-short",
};

/**
 * One credential that pdmux hands to hosts: its value, for one that is there or one that the value makes.
 *
 * ⚠ ONLY FOR A KEY WITH `hosts:credentials`. It chooses the hosts, as it may for a stored credential, and is held to what a
 * key may do there. The person sees the hosts by name, and the value never goes to one that was not among them then.
 */
export class HostCredentialPlace implements SecretRequestPlace {
  readonly kind = "host-credential";
  readonly needs: NeededPermission = { permission: "hosts:credentials", refusal: CREDENTIALS_NEED_PERSON };

  constructor(private readonly credentials: Pick<HostCredentialsService, "list" | "awaited" | "entry" | "writing" | "delivered">) {}

  async ask(organizationId: string, { target: name, settings }: SecretAsk): Promise<AskedPlace> {
    const parsed = asked.safeParse(settings);
    if (!name || !parsed.success) {
      throw new AppException("VALIDATION_ERROR", `host-credential takes target, the credential's name, and for a new one settings with credential { kind (${HOST_CREDENTIAL_KINDS.join(", ")}), target, targets, replaceExisting } and nothing else. The value is entered by the person, never sent here`, 400);
    }
    const { credential: made } = parsed.data;
    const here = made ? null : (await this.credentials.list(organizationId)).credentials.find((entry) => entry.name === name);
    if (here === undefined) throw new AppException("CREDENTIAL_NOT_FOUND", "There is no credential of this name. For a new one say in settings.credential what it is", 404);
    const plan = await this.credentials.awaited(organizationId, made ? { id: null, input: { name, ...made } } : { id: here!.id }, true);
    const { id: _new, name: _name, ...now } = plan.credential;
    return {
      slot: name, target: { type: "host-credential", id: here?.id ?? null, name },
      address: null, addressCheck: "unknown", replaces: here !== null,
      settings: { credential: now, hosts: plan.hosts.map(({ hostId }) => hostId) },
    };
  }

  async look(request: SecretRequest): Promise<PlaceNow> {
    const settings = stored.parse(request.settings);
    const plan = await this.planOf(request);
    const seen = { addressCheck: "unknown", replaces: request.targetId !== null && plan !== null, fields: FIELDS } as const;
    if (!plan) return { ...seen, state: "target-gone", detail: { kind: this.kind, credential: settings.credential, hosts: [] } };
    const { kind, target, targets, replaceExisting } = plan.credential;
    return { ...seen, state: movedSince(settings, plan) ? "address-changed" : "waiting", detail: { kind: this.kind, credential: { kind, target, targets, replaceExisting }, hosts: plan.hosts } };
  }

  async take(request: SecretRequest, values: Readonly<Record<string, string>>): Promise<(manager: EntityManager) => Promise<WrittenPlace>> {
    const value = values[FIELD] ?? "";
    // ⚠ NEVER TRIMMED: a file's last line break is part of it.
    const problem = hostCredentialValueProblem(value);
    if (problem) throw secretValueInvalid(FIELD, value.trim() === "" ? "empty" : (PROBLEMS[problem] ?? "characters"));
    // The scope's turn is held (`holding`): what is read here is what is so when it is written.
    const plan = await this.planOf(request);
    if (!plan) return async () => ({ state: "target-gone" });
    if (movedSince(stored.parse(request.settings), plan)) return async () => ({ state: "address-changed" });
    const write = await this.credentials.entry(request.organizationId, awaitedOf(request), value, request.userId);
    return async (manager) => {
      const { id, changed } = await write(manager);
      return { state: "stored", replaced: request.targetId !== null, targetId: id, after: () => this.credentials.delivered(changed) };
    };
  }

  /** ⚠ TAGS AND TARGETS CHANGE UNDER THE SAME LOCK, so the hosts that were looked at are those that receive the value. */
  holding<T>(request: SecretRequest, work: () => Promise<T>): Promise<T> {
    return this.credentials.writing([request.organizationId], work);
  }

  /** Null when it was deleted, or can no longer be made as it was asked for. */
  private async planOf(request: SecretRequest): Promise<AwaitedPlan | null> {
    try {
      return await this.credentials.awaited(request.organizationId, awaitedOf(request));
    } catch (error) {
      if (error instanceof AppException && error.statusCode < 500) return null;
      throw error;
    }
  }
}

function awaitedOf(request: SecretRequest): AwaitedCredential {
  return request.targetId ? { id: request.targetId } : { id: null, input: { name: request.targetName, ...stored.parse(request.settings).credential } };
}

/** Whether the value would now reach a host that was not asked for, or overwrite files that it was not to. */
function movedSince({ credential, hosts }: z.infer<typeof stored>, now: AwaitedPlan): boolean {
  return now.hosts.some(({ hostId }) => !hosts.includes(hostId)) || (now.credential.replaceExisting && !credential.replaceExisting);
}
