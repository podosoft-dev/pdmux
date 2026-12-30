import { AsyncLocalStorage } from "node:async_hooks";
import { isIP } from "node:net";
import { AppException } from "../common/app-exception";
import { checkedAddresses, createEgressSender, EgressError, isNonPublicAddress, type AddressResolver, type EgressSender, type ResolvedAddress } from "../http-connections/http-egress";
import { egressFetch, type Fetch } from "../http-connections/egress-fetch";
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
 * ⚠ THE ADDRESS CHECKED IS THE ADDRESS CONNECTED TO. A channel sends with `fetch`, which looks the name up
 * again, and by then it may answer something else. So what a channel fetches while it sends goes through
 * `fetchOutside`, which connects to the addresses it checked (`createEgressSender`).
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

/** The addresses of a public host. Throws, in words for the log and the answer to a test, when it is not public or does not resolve. */
async function publicAddresses(host: string, resolve?: AddressResolver): Promise<ResolvedAddress[]> {
  try {
    return await checkedAddresses(host, false, resolve);
  } catch (error) {
    if (error instanceof EgressError && error.code === "HTTP_PRIVATE_ADDRESS") throw new NotifyChannelError(REFUSED);
    throw new NotifyChannelError("host not found", { retryable: true });
  }
}

/** How a request is sent once its addresses are checked. A test gives its own, to see them. */
export type Connect = (addresses: ResolvedAddress[]) => EgressSender;
const connectTo: Connect = (addresses) => createEgressSender(async () => addresses);

/** Of an answer only the status and a short reason are read. */
const ANSWER_BYTES = 64 * 1024;

/** `fetch` for a notification: to the addresses checked here and no other. A host in NOTIFY_PRIVATE_HOSTS goes to `plain`. */
export function fetchOutside(env: NodeJS.ProcessEnv, resolve?: AddressResolver, connect: Connect = connectTo, plain: Fetch = fetch): Fetch {
  return async (input, init) => {
    if (input instanceof Request) throw new TypeError("unsupported request");
    const host = hostToCheck(String(input), env);
    if (!host) return plain(input, init);
    return egressFetch(async (request) => {
      const answer = await connect(await publicAddresses(host, resolve))(request);
      // No `Response` can be made of these.
      if (answer.status < 200 || answer.status > 599) throw new NotifyChannelError(`HTTP ${answer.status}`, { retryable: true });
      return answer;
    }, { maxBytes: ANSWER_BYTES, statusOnly: true })(input, init);
  };
}

/** The `fetch` of the delivery that is running, seen only by what that delivery calls. */
const sending = new AsyncLocalStorage<Fetch>();
let routed: typeof fetch | null = null;

/**
 * Runs `send` with every `fetch` in it going through `fetchOutside`.
 *
 * ⚠ THE CHANNELS TAKE NO SENDER: they call the global `fetch` from a managed file. So the global one asks which
 * delivery is running; outside of one it is the `fetch` it was. One put in its place later is wrapped in turn.
 */
function sendingOutside<T>(send: () => Promise<T>, env: NodeJS.ProcessEnv, resolve?: AddressResolver, connect?: Connect): Promise<T> {
  if (globalThis.fetch !== routed) {
    const before = globalThis.fetch;
    const route: Fetch = (input, init) => (sending.getStore() ?? before)(input, init);
    routed = Object.assign(route, { preconnect: before.preconnect }) as typeof fetch;
    globalThis.fetch = routed;
  }
  const plain: Fetch = (input, init) => sending.exit(() => fetch(input, init));
  return sending.run(fetchOutside(env, resolve, connect, plain), send);
}

/** Has `service` check each address before a channel sends there, and send to what was checked. */
export function sendOnlyOutside(service: NotifyService, env: NodeJS.ProcessEnv = process.env, resolve?: AddressResolver, connect?: Connect): void {
  // The service gets a table of its own: the channels are shared by the whole process.
  const channels = Object.fromEntries(Object.entries(service["channels"]).map(([type, channel]) => {
    const keys = addressKeys(channel);
    if (keys.length === 0) return [type, channel];
    const send: TargetChannel["send"] = async (outgoing, settings, signal) => {
      // Before the channel, whose own check knows fewer ranges.
      for (const key of keys) {
        const host = settings[key] ? hostToCheck(settings[key], env) : null;
        if (host) await publicAddresses(host, resolve);
      }
      return sendingOutside(() => channel.send(outgoing, settings, signal), env, resolve, connect);
    };
    return [type, { ...channel, send }];
  }));
  Object.defineProperty(service, "channels", { value: channels });
}
