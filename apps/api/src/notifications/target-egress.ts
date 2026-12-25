import { isIP } from "node:net";
import { AppException } from "../common/app-exception";
import { checkedAddresses, EgressError, isNonPublicAddress, type AddressResolver } from "../http-connections/http-egress";
import { TARGET_CHANNELS, type TargetChannel } from "../notify/notify-channels";
import { NotifyChannelError } from "../notify/notifier";
import type { NotifyService, TargetInput } from "../notify/notify-service";

/**
 * A notification target is held to the rule a workflow's request is held to (`isNonPublicAddress`): the
 * channels' own check knows fewer ranges, and fewer of the ways an IPv6 address carries an IPv4 one. Hosts
 * in NOTIFY_PRIVATE_HOSTS are allowed as before.
 *
 * An address written as a number is refused when it is saved. A name is looked up when something is sent:
 * what it resolves to is of that moment, and its lookup may fail while the target is being set up.
 *
 * ⚠ THE CHANNEL LOOKS THE NAME UP AGAIN to send. This is not the pinning of `createEgressSender`.
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT (`isPrivateAddress` in `notify/notify-channels.ts`, a managed file).
 * The tests stay.
 */
const REFUSED = "private address not allowed; add the host to NOTIFY_PRIVATE_HOSTS";

/** The host of a URL, or null when there is nothing to check. */
function hostToCheck(value: string, env: NodeJS.ProcessEnv): string | null {
  // What is no URL is refused by the service or the channel, in its own words.
  if (!URL.canParse(value)) return null;
  const host = new URL(value).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const allowed = (env.NOTIFY_PRIVATE_HOSTS ?? "").split(",").map((entry) => entry.trim().toLowerCase());
  return allowed.includes(host) ? null : host;
}

/** The settings of a channel that say where it sends. */
function addressKeys(channel: TargetChannel): string[] {
  return channel.fields.filter(({ key, kind }) => kind === "url" || /url$/i.test(key)).map(({ key }) => key);
}

/** Refuses an address written as a number that is not public, among settings about to be saved. */
export function assertSavableAddresses(type: string | undefined, settings: TargetInput["settings"], env: NodeJS.ProcessEnv, stored: Readonly<Record<string, string>> = {}): void {
  const channel: TargetChannel | undefined = TARGET_CHANNELS[type as keyof typeof TARGET_CHANNELS];
  for (const key of channel ? addressKeys(channel) : []) {
    const value = settings?.[key];
    // One sent back as it is stored does not keep the rest of the target from being changed.
    if (typeof value !== "string" || value.trim() === stored[key]) continue;
    const host = hostToCheck(value.trim(), env);
    if (host && isIP(host) && isNonPublicAddress(host)) throw new AppException("VALIDATION_ERROR", `${key}: ${REFUSED}`, 400);
  }
}

/** Throws, in words for the log and the answer to a test, when the host is not public or does not resolve. */
export async function assertPublicHost(value: string, env: NodeJS.ProcessEnv, resolve?: AddressResolver): Promise<void> {
  const host = hostToCheck(value, env);
  if (!host) return;
  try {
    await checkedAddresses(host, false, resolve);
  } catch (error) {
    if (error instanceof EgressError && error.code === "HTTP_PRIVATE_ADDRESS") throw new NotifyChannelError(REFUSED);
    throw new NotifyChannelError("host not found", { retryable: true });
  }
}

/** Has `service` check each address before a channel sends there. */
export function sendOnlyOutside(service: NotifyService, env: NodeJS.ProcessEnv = process.env, resolve?: AddressResolver): void {
  // The service gets a table of its own: the channels are shared by the whole process.
  const channels = Object.fromEntries(Object.entries(service["channels"]).map(([type, channel]) => {
    const send: TargetChannel["send"] = async (outgoing, settings, signal) => {
      for (const key of addressKeys(channel)) if (settings[key]) await assertPublicHost(settings[key], env, resolve);
      return channel.send(outgoing, settings, signal);
    };
    return [type, { ...channel, send }];
  }));
  Object.defineProperty(service, "channels", { value: channels });
}
