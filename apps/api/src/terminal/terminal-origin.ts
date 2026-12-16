import { getAuth } from "../auth/auth-provider";
import { AppException } from "../common/app-exception";

/**
 * Whether the page that asks for a terminal is one of this pdmux's own.
 *
 * A browser attaches its cookies to a WebSocket whichever page opens it, and no CORS rule applies to
 * one, so the upgrade itself has to look at who asks. Every browser says so in `Origin`, and a page
 * cannot change or leave out that header.
 *
 * ⚠ ONLY A BROWSER WITH A LOGIN IS ASKED. The desktop app's relay sends a cookie and no Origin, a
 * script an API key, the iPhone app a bearer token and no cookie: none of them is a page. So a request
 * without an Origin, or without a cookie, is judged by its credentials alone, as before.
 */
export type TerminalOriginGuard = (headers: Headers) => Promise<void>;

export interface TerminalOriginOptions {
  log: { warn(message: string): void };
  /** The addresses this deployment says are its own. */
  list?: () => string | undefined;
  /** Whether a sign-in from that origin is accepted: the same list, patterns included. */
  trusted?: (origin: string) => Promise<boolean>;
}

/** How many different refused addresses are named in the log; a page can make up as many as it likes. */
const NAMED = 20;

function originOf(value: string): string | null {
  if (!URL.canParse(value)) return null;
  // What is not http(s), and a page without an address of its own, has the origin "null".
  const { origin } = new URL(value);
  return origin === "null" ? null : origin;
}

/**
 * Whether the page came from the address this request went to. It holds whatever the list says: the
 * gateway in front passes `Host` on, and a page cannot choose it. Only the host and port are compared,
 * because TLS ends at the gateway.
 */
function sameAddress(origin: string, headers: Headers): boolean {
  const host = headers.get("host");
  return host !== null && originOf(`${new URL(origin).protocol}//${host}`) === origin;
}

async function acceptedAtSignIn(origin: string): Promise<boolean> {
  return (await getAuth().$context).isTrustedOrigin(origin);
}

/**
 * Refuses a terminal to a page that is not pdmux's own.
 *
 * ⚠ WITHOUT `CORS_ORIGIN` NOTHING IS REFUSED, as before: such a deployment has not said which
 * addresses are its own, and a guess would lock its people out of every terminal. The log says so once.
 */
export function createTerminalOriginGuard({
  log,
  list = () => process.env.CORS_ORIGIN,
  trusted = acceptedAtSignIn,
}: TerminalOriginOptions): TerminalOriginGuard {
  let told = false;
  const named = new Set<string>();
  return async (headers) => {
    const sent = headers.get("origin");
    if (sent === null || !headers.has("cookie")) return;
    const page = originOf(sent);
    if (page !== null && sameAddress(page, headers)) return;
    if (!list()?.trim()) {
      if (!told) log.warn("CORS_ORIGIN is not set, so a page of any address may open a terminal. Set it to the addresses pdmux is used at");
      told = true;
      return;
    }
    if (page !== null && (await trusted(page))) return;
    const address = sent.slice(0, 200);
    if (!named.has(address) && named.size < NAMED) {
      named.add(address);
      log.warn(`Refused a terminal to a page at ${JSON.stringify(address)}. If pdmux is used at that address, add it to CORS_ORIGIN`);
    }
    throw new AppException("ORIGIN_NOT_ALLOWED", "This page may not open a terminal", 403);
  };
}
