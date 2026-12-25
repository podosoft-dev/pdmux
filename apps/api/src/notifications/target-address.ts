import { sameAddress } from "@pdmux/core";
import { decryptSecret } from "@podosoft/podokit-auth";
import type { SQL } from "bun";
import { AppException } from "../common/app-exception";
import { DATABASE, type ServiceRegistry } from "../core/services";
import { DEFAULT_NTFY_SERVER, TARGET_CHANNELS } from "../notify/notify-channels";
import { setNotifyChannel } from "../notify/notifier";
import type { NotifyService, TargetInput } from "../notify/notify-service";
import { NOTIFY_SERVICE } from "../notify/notifier.module";
import { operatorWebhook } from "./operator-webhook";
import { assertSavableAddresses, sendOnlyOutside } from "./target-egress";

/**
 * A notification target's stored secret goes only to the address it was entered for: a change of the
 * address asks for the secret again. Without this, whoever may change a target could point it at a
 * server of their own and read the token there, or have it sent messages that carry a valid signature.
 *
 * It concerns the channels that keep an address beside a secret: ntfy (the server and its token) and a
 * webhook (the URL, itself kept secret, and its signing secret). Where the address is the only secret
 * (Slack, Discord, Teams) or is fixed (Telegram, Pushover), there is nothing to keep apart.
 *
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT. The service is PodoKit's (`notify/notify-service.ts`, a managed
 * file). It is changed where it is registered, so the admin routes, the MCP tools and whatever else
 * holds it get the rule. Once `updateTarget` refuses this itself, delete this file and its
 * registration; the tests stay.
 *
 * ⚠ SERVER ONLY. The desktop build swaps this file, as it swaps the notifier (`tools/desktop-build-profile.mjs`).
 */
export function registerTargetAddressRule(services: ServiceRegistry): void {
  const service = services.tryResolve(NOTIFY_SERVICE);
  if (!service) return;
  keepSecretsAtTheirAddress(service, services.resolve(DATABASE).sql);
  sendOnlyOutside(service);
  setNotifyChannel("webhook", operatorWebhook());
}

/** A target as it is stored: its settings, and its secrets sealed, both as JSON text. */
interface StoredTarget { channel: string; settings: string; secrets: string }

/** The rules for saving a target: its secrets stay with its address, and that is a public one (`target-egress.ts`). */
export function keepSecretsAtTheirAddress(service: Pick<NotifyService, "createTarget" | "updateTarget">, sql: SQL, env: NodeJS.ProcessEnv = process.env): void {
  const create = service.createTarget.bind(service);
  service.createTarget = async (input, actorId) => {
    assertSavableAddresses(input.channel, input.settings, env);
    return create(input, actorId);
  };
  const update = service.updateTarget.bind(service);
  service.updateTarget = async (id, input, actorId) => {
    if (!input.settings) return update(id, input, actorId);
    const [target] = await sql<StoredTarget[]>`SELECT "channel", "settings", "secrets" FROM "notify_targets" WHERE "id" = ${id}`;
    if (target) assertSavableAddresses(target.channel, input.settings, env, JSON.parse(target.settings) as Record<string, string>);
    // Without one the service refuses the change itself.
    return update(id, target ? { ...input, settings: boundSettings(target, input.settings) } : input, actorId);
  };
}

/** Where a channel sends when its address is left empty. */
const DEFAULT_ADDRESS: Readonly<Record<string, string>> = { ntfy: DEFAULT_NTFY_SERVER };
/** The address of a channel that keeps it as a secret, beside another one. */
const SECRET_ADDRESS: Readonly<Record<string, string>> = { webhook: "url" };

/** A sealed address, or none when it cannot be read any more: any address is another one then. */
function unsealed(sealed: string | undefined): string {
  try {
    return sealed ? decryptSecret(sealed) : "";
  } catch {
    return "";
  }
}

/** Whether two webhook URLs make the same request: here a slash at the end or the query makes another one. */
function sameUrl(one: string, other: string): boolean {
  return one === other || (URL.canParse(one) && URL.canParse(other) && new URL(one).href === new URL(other).href);
}

/**
 * The settings as the update may apply them, or a refusal.
 *
 * ⚠ THE SERVICE READS THE TARGET AGAIN, and somebody may have changed it in between. So what is passed
 * on never leaves it to pair an address from here with a secret it finds there: either the address and
 * every secret are said, or the address is left out and stays with the secret stored beside it.
 */
function boundSettings(target: StoredTarget, input: NonNullable<TargetInput["settings"]>): NonNullable<TargetInput["settings"]> {
  const fields = TARGET_CHANNELS[target.channel as keyof typeof TARGET_CHANNELS]?.fields ?? [];
  const sealedAddress = SECRET_ADDRESS[target.channel];
  const addresses = fields.filter((field) => field.kind === "url" || field.key === sealedAddress).map((field) => field.key);
  const secrets = fields.filter((field) => field.kind === "secret" && field.key !== sealedAddress).map((field) => field.key);
  if (addresses.length === 0 || secrets.length === 0) return input;

  const settings = { ...input };
  const sealed = JSON.parse(target.secrets) as Record<string, string>;
  const plain = JSON.parse(target.settings) as Record<string, string>;
  const stored = (key: string): string => (key === sealedAddress ? unsealed(sealed[key]) : plain[key]) ?? "";
  // Left out or blank keeps what is stored, for an address that is a secret as for any other; null removes it.
  const isKept = (key: string): boolean => settings[key] !== null && !settings[key]?.trim();
  if (sealedAddress && isKept(sealedAddress)) delete settings[sealedAddress];

  const address = (value: string | null | undefined): string => value?.trim() || (DEFAULT_ADDRESS[target.channel] ?? "");
  const moved = addresses.some((key) => settings[key] !== undefined && !(key === sealedAddress ? sameUrl : sameAddress)(address(stored(key)), address(settings[key])));
  const kept = secrets.filter(isKept);
  if (moved) {
    if (kept.some((key) => sealed[key])) {
      throw new AppException("TARGET_SECRET_REQUIRED", "The address changed: enter the stored secret again", 400, { settings: kept });
    }
    for (const key of kept) settings[key] = null;
  }
  for (const key of addresses) {
    if (!moved && kept.length > 0) delete settings[key];
    else if (settings[key] === undefined) settings[key] = stored(key);
  }
  return settings;
}
