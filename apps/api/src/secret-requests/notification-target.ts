import { createHash } from "node:crypto";
import { connectionTarget, sameAddress, secretHeaderValue, type NotificationTargetDetail, type SecretAddressCheck, type SecretValueProblem } from "@pdmux/core";
import type { SQL } from "bun";
import type { DataSource, EntityManager } from "typeorm";
import { z } from "zod";

import { AppException } from "../common/app-exception";
import { assertStorable } from "../common/text-cut";
import { keepSecretsAtTheirAddress } from "../notifications/target-address";
import { assertSavableAddresses } from "../notifications/target-egress";
import { DEFAULT_NTFY_SERVER, DEFAULT_PUSHOVER_API_URL, DEFAULT_TELEGRAM_API_URL, TARGET_CHANNELS, type TargetChannel } from "../notify/notify-channels";
import { MAX_TARGETS, NotifyService, type AuditNote } from "../notify/notify-service";
import type { SecretRequest } from "./secret-request.entity";
import { secretValueInvalid, type AskedPlace, type PlaceNow, type SecretAsk, type SecretRequestPlace, type WrittenPlace } from "./secret-request-place";

/**
 * The secrets of a notification target: of one that is there, or of one that the values make.
 *
 * ⚠ SAVED BY THE NOTIFIER'S OWN SERVICE, over the transaction of the request (`serviceOver`), with the address rules of
 * `notifications/target-address.ts` around it. So what the settings page refuses is refused here too.
 */

const asked = z.strictObject({
  channel: z.string().optional(),
  enabled: z.boolean().optional(),
  settings: z.record(z.string(), z.string()).optional(),
  secrets: z.array(z.string()).min(1).max(8).optional(),
});
const plain = z.record(z.string(), z.string());
const stored = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), channel: z.string(), enabled: z.boolean(), settings: plain, secrets: z.array(z.string()) }),
  z.object({ action: z.literal("replace"), channel: z.string(), secrets: z.array(z.string()), sealedAddress: z.string().nullable() }),
]);
type Stored = z.infer<typeof stored>;

/** The channels whose address is a secret itself, and the setting that holds it. */
const SECRET_ADDRESS: Readonly<Record<string, string>> = { slack: "webhookUrl", discord: "webhookUrl", teams: "webhookUrl", webhook: "url" };

interface TargetRow { id: string; name: string; channel: string; enabled: unknown; settings: string; secrets: string }
interface Address { address: string | null; addressCheck: SecretAddressCheck; addressHidden: NotificationTargetDetail["addressHidden"] }

const refuse = (message: string, code = "VALIDATION_ERROR", status = 400): AppException => new AppException(code, message, status);
const channelOf = (type: string): TargetChannel | undefined => (Object.hasOwn(TARGET_CHANNELS, type) ? TARGET_CHANNELS[type as keyof typeof TARGET_CHANNELS] : undefined);
const secretKeys = (channel: TargetChannel): string[] => channel.fields.filter(({ kind }) => kind === "secret").map(({ key }) => key);
const read = (json: string): Record<string, string> => JSON.parse(json) as Record<string, string>;

export class NotificationTargetPlace implements SecretRequestPlace {
  readonly kind = "notification-target";

  constructor(
    private readonly db: DataSource,
    private readonly notifier: () => NotifyService | null,
    private readonly isServerAdmin: (userId: string) => Promise<boolean>,
  ) {}

  /** The targets are the whole server's, so their settings and tools ask for more than the fleet's administrator. */
  async assertMay({ userId }: { userId: string }): Promise<void> {
    if (!(await this.isServerAdmin(userId))) throw refuse("Administrator access is required", "ADMIN_REQUIRED", 403);
  }

  async ask(_organizationId: string, { target, settings }: SecretAsk): Promise<AskedPlace> {
    const notifier = this.notifier();
    if (!notifier) throw refuse("This server has no notifier", "NOTIFY_UNAVAILABLE", 503);
    const name = target?.trim() ?? "";
    const parsed = asked.safeParse(settings);
    if (!parsed.success || name === "" || name.length > 80) {
      throw refuse("notification-target takes target, the target's name of up to 80 characters, and settings with channel, settings (texts), enabled and secrets (names) and nothing else. The secrets are entered by the person, never sent here");
    }
    const { channel: type, ...more } = parsed.data;
    const [row] = await this.db.query<TargetRow[]>('SELECT * FROM "notify_targets" WHERE "name" = $1', [name]);
    if (type === undefined) {
      if (more.settings || more.enabled !== undefined) throw refuse("Without channel only the secrets of a target are replaced; notify_targets_update changes its other settings");
      if (!row) throw refuse("Notification target not found. To make one, say its channel", "TARGET_NOT_FOUND", 404);
      return this.replacing(row, more.secrets);
    }
    if (row) throw refuse("A target with this name exists. To replace its secrets, leave channel out", "TARGET_NAME_TAKEN", 409);
    return this.creating(notifier, name, type, more);
  }

  private async creating(notifier: NotifyService, name: string, type: string, more: Omit<z.infer<typeof asked>, "channel">): Promise<AskedPlace> {
    const channel = channelOf(type);
    if (!channel) throw refuse(`channel is one of ${Object.keys(TARGET_CHANNELS).join(", ")}`);
    const given = more.settings ?? {};
    // A setting that is a secret in any channel is refused in all of them, as the other tools do.
    const secret = [...new Set(Object.values(TARGET_CHANNELS).flatMap(secretKeys))].filter((key) => Object.hasOwn(given, key));
    if (secret.length > 0) {
      throw new AppException("NOTIFY_SECRET_NOT_ACCEPTED", `A secret is never sent here: ${secret.join(", ")}. The person enters it on the page; list its name in secrets`, 400, { secret });
    }
    const open = [...channel.fields.filter(({ kind }) => kind !== "secret").map(({ key }) => key), "locale"];
    if (!Object.keys(given).every((key) => open.includes(key))) throw refuse(`settings of ${type} may have ${open.join(", ")}`);
    for (const { key, kind } of channel.fields) {
      // A user name, a query or a fragment may be a password, and the address is shown and kept as text.
      if (kind === "url" && given[key]?.trim() && !connectionTarget(given[key].trim())) throw refuse(`${key} is an http(s) address without a user name, a query or a fragment`);
    }
    assertStorable({ name, ...given });
    const secrets = this.wanted(type, channel, more.secrets);
    // The service's own judgement of the settings, as if the person had entered something already.
    const settings = notifier["mergeSettings"](channel, { ...given, ...Object.fromEntries(secrets.map((key) => [key, "-"])) }, {}, {}).settings;
    assertSavableAddresses(type, settings, process.env);
    const [{ count } = { count: 0 }] = await this.db.query<{ count: number | string }[]>('SELECT COUNT(*) AS "count" FROM "notify_targets"');
    if (Number(count) >= MAX_TARGETS) throw refuse(`at most ${MAX_TARGETS} targets`);
    const { address, addressCheck } = addressOf(type, settings, secrets);
    return {
      slot: `new ${name}`, target: { type: "notification-target", id: null, name }, address, addressCheck, replaces: false,
      settings: { action: "create", channel: type, enabled: more.enabled ?? true, settings, secrets } satisfies Stored,
    };
  }

  private replacing(row: TargetRow, wanted: string[] | undefined): AskedPlace {
    const channel = channelOf(row.channel);
    if (!channel) throw refuse("This target's channel is not known here");
    const sealed = read(row.secrets);
    const secrets = this.wanted(row.channel, channel, wanted, sealed);
    const { address, addressCheck } = addressOf(row.channel, read(row.settings), secrets);
    return {
      slot: row.id, target: { type: "notification-target", id: row.id, name: row.name }, address, addressCheck,
      replaces: secrets.some((key) => sealed[key]),
      settings: { action: "replace", channel: row.channel, secrets, sealedAddress: sealedAddress(row, secrets) } satisfies Stored,
    };
  }

  /** The secrets to ask for: those named, or the required ones. `sealed`: what a target that is there has. */
  private wanted(type: string, channel: TargetChannel, named: string[] | undefined, sealed?: Record<string, string>): string[] {
    const all = secretKeys(channel);
    if (all.length === 0) throw refuse(`${type} has no secret: notify_targets_create and notify_targets_update do without a person`);
    const required = channel.fields.filter((field) => field.kind === "secret" && field.required).map(({ key }) => key);
    const address = SECRET_ADDRESS[type];
    // Another address asks for every secret beside it again (`target-address.ts`).
    const beside = (keys: string[]): string[] => (sealed && address && keys.includes(address) ? all.filter((key) => sealed[key]) : []);
    const standard = required.length > 0 ? required : all;
    if (!named) return all.filter((key) => standard.includes(key) || beside(standard).includes(key));
    if (!named.every((key) => all.includes(key))) throw refuse(`secrets of ${type} may be ${all.join(", ")}`);
    const missing = (sealed ? beside(named) : required).filter((key) => !named.includes(key));
    if (missing.length > 0) throw refuse(`secrets also needs ${missing.join(", ")}: ${sealed ? "another address asks for the secrets stored beside it again" : `${type} requires it`}`);
    return all.filter((key) => named.includes(key));
  }

  async look(request: SecretRequest, within?: EntityManager): Promise<PlaceNow> {
    const wanted = stored.parse(request.settings);
    const row = wanted.action === "replace" ? await rowOf(within ?? this.db.manager, request.targetId, within?.connection.options.type === "postgres") : null;
    const settings = wanted.action === "create" ? wanted.settings : row ? read(row.settings) : {};
    const { addressCheck, addressHidden } = addressOf(wanted.channel, settings, wanted.secrets);
    const target = wanted.action === "create" ? { enabled: wanted.enabled, settings } : row ? { enabled: Boolean(row.enabled), settings } : null;
    const sealed = row ? read(row.secrets) : {};
    return {
      state: stateOf(request, wanted, row),
      addressCheck,
      replaces: wanted.secrets.some((key) => sealed[key]),
      fields: wanted.secrets.map((name) => ({ name, maxLength: maxLength(wanted.channel, name) })),
      detail: { kind: this.kind, action: wanted.action, channel: wanted.channel, addressHidden, target },
    };
  }

  async take(request: SecretRequest, values: Readonly<Record<string, string>>): Promise<(manager: EntityManager) => Promise<WrittenPlace>> {
    const wanted = stored.parse(request.settings);
    const secrets = Object.fromEntries(wanted.secrets.map((key) => [key, enteredValue(wanted.channel, key, values[key] ?? "")]));
    const notifier = this.notifier();
    if (!notifier) throw refuse("This server has no notifier", "NOTIFY_UNAVAILABLE", 503);
    return async (manager) => {
      const postgres = manager.connection.options.type === "postgres";
      // Two of one name would end the transaction with the database's error, and not with the service's refusal.
      if (postgres && wanted.action === "create") await manager.query('LOCK TABLE "notify_targets" IN SHARE ROW EXCLUSIVE MODE');
      const row = wanted.action === "replace" ? await rowOf(manager, request.targetId, postgres) : null;
      const state = stateOf(request, wanted, row);
      if (state !== "waiting") return { state };
      const { service, notes } = serviceOver(manager);
      if (wanted.action === "create" && (await manager.query<unknown[]>('SELECT 1 FROM "notify_targets" WHERE "name" = $1', [request.targetName])).length > 0) {
        throw refuse("A target with this name exists", "TARGET_NAME_TAKEN", 409);
      }
      const { id } = wanted.action === "create"
        ? await service.createTarget({ name: request.targetName, channel: wanted.channel, enabled: wanted.enabled, settings: { ...wanted.settings, ...secrets } }, request.userId)
        : await service.updateTarget(request.targetId ?? "", { settings: secrets }, request.userId);
      const had = row ? read(row.secrets) : {};
      return {
        state: "stored", replaced: wanted.secrets.some((key) => had[key]), targetId: id,
        // The reader of the bots' updates, and the notifier's own audit rows.
        after: () => { for (const note of notes) notifier["audit"](note); notifier["targetsChanged"](); },
      };
    };
  }
}

/**
 * Where the values go. ⚠ TELEGRAM_API_URL AND PUSHOVER_API_URL ARE THE OPERATOR'S: another address than the service's own is
 * shown as it is, and nothing says whether it is right.
 */
function addressOf(channel: string, settings: Readonly<Record<string, string>>, secrets: readonly string[]): Address {
  const own: Readonly<Record<string, readonly [now: string, official: string]>> = {
    telegram: [process.env.TELEGRAM_API_URL || DEFAULT_TELEGRAM_API_URL, DEFAULT_TELEGRAM_API_URL],
    pushover: [process.env.PUSHOVER_API_URL || DEFAULT_PUSHOVER_API_URL, DEFAULT_PUSHOVER_API_URL],
    ntfy: [settings.server || DEFAULT_NTFY_SERVER, DEFAULT_NTFY_SERVER],
  };
  const known = own[channel];
  if (known) return { address: known[0], addressCheck: sameAddress(...known) ? "official" : "unknown", addressHidden: null };
  return { address: null, addressCheck: "unknown", addressHidden: secrets.includes(SECRET_ADDRESS[channel] ?? "") ? "entered" : "stored" };
}

/**
 * Names the secret address that stays, for a request that enters another secret beside it: a hash of the sealed text,
 * which is another one each time an address is stored. ⚠ NOT OF THE ADDRESS, which could be guessed from its hash.
 */
function sealedAddress(row: TargetRow, secrets: readonly string[]): string | null {
  const key = SECRET_ADDRESS[row.channel];
  if (!key || secrets.includes(key)) return null;
  return createHash("sha256").update(read(row.secrets)[key] ?? "").digest("hex");
}

/** ⚠ ASKED BEFORE THE TRANSACTION AND WITHIN IT, over the row as it is then. */
function stateOf(request: SecretRequest, wanted: Stored, row: TargetRow | null): PlaceNow["state"] {
  if (wanted.action === "replace" && (!row || row.channel !== wanted.channel)) return "target-gone";
  const { address } = addressOf(wanted.channel, wanted.action === "create" ? wanted.settings : read(row!.settings), wanted.secrets);
  const same = address === null || request.address === null ? address === request.address : sameAddress(address, request.address);
  return same && (wanted.action === "create" || sealedAddress(row!, wanted.secrets) === wanted.sealedAddress) ? "waiting" : "address-changed";
}

async function rowOf(manager: EntityManager, id: string | null, lock = false): Promise<TargetRow | null> {
  const [row] = await manager.query<TargetRow[]>(`SELECT * FROM "notify_targets" WHERE "id" = $1${lock ? " FOR UPDATE" : ""}`, [id]);
  return row ?? null;
}

const maxLength = (channel: string, key: string): number => channelOf(channel)?.fields.find((field) => field.key === key)?.maxLength ?? 0;

/** The value as it is stored, or what is wrong with it. */
function enteredValue(channel: string, key: string, entered: string): string {
  const max = maxLength(channel, key);
  // A signing secret is never sent, so it may have any letters.
  const judged = key === "signingSecret" ? signingSecret(entered, max) : secretHeaderValue(entered, "raw", max);
  if (!judged.ok) throw secretValueInvalid(key, judged.problem);
  if (SECRET_ADDRESS[channel] === key) {
    if (!/^https?:\/\//i.test(judged.value) || !URL.canParse(judged.value)) throw secretValueInvalid(key, "not-url");
    try {
      assertSavableAddresses(channel, { [key]: judged.value }, process.env);
    } catch {
      throw secretValueInvalid(key, "private-address");
    }
  }
  return judged.value;
}

function signingSecret(entered: string, max: number): { ok: true; value: string } | { ok: false; problem: SecretValueProblem } {
  if (/[\r\n]/.test(entered)) return { ok: false, problem: "line-break" };
  if (/\p{Cc}|\p{Cs}/u.test(entered)) return { ok: false, problem: "characters" };
  const value = entered.trim();
  if (value === "") return { ok: false, problem: "empty" };
  return value.length > max ? { ok: false, problem: "too-long" } : { ok: true, value };
}

/** What the notifier asks of Bun's SQL for a target, a template with values that answers rows, over TypeORM's connection. */
export function sqlOver(manager: EntityManager): SQL {
  return ((parts: TemplateStringsArray, ...values: unknown[]) =>
    manager.query<unknown[]>(parts.reduce((text, part, at) => `${text}$${at}${part}`), values)) as unknown as SQL;
}

/** The notifier's service with the address rules, reading and writing through `manager`. It sends nothing. `notes`: its audit rows, for after the commit. */
function serviceOver(manager: EntityManager): { service: NotifyService; notes: AuditNote[] } {
  const sql = sqlOver(manager);
  const notes: AuditNote[] = [];
  const service = new NotifyService({ sql, audit: (note) => { notes.push(note); } });
  keepSecretsAtTheirAddress(service, sql);
  return { service, notes };
}
