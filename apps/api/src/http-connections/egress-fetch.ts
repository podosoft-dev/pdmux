import { EgressError, type EgressSender } from "./http-egress";

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The caller's signal ends a request; this only bounds one that has none. */
const TIMEOUT_MS = 30_000;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** What `fetch` makes of a name and a password written in the URL: nothing when they cannot be read. */
function basicOf(url: URL): string | null {
  if (!url.username && !url.password) return null;
  try {
    return `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString("base64")}`;
  } catch {
    return null;
  }
}

/**
 * An egress sender as a `fetch`, for code that was written for one: it connects to public addresses only, to the ones
 * that were checked, and otherwise answers as `fetch` does.
 *
 * ⚠ ONLY WHAT ITS CALLERS USE: a URL, a text as the body, `signal`, `redirect` and `tls.ca`. It follows no redirect.
 * `statusOnly` is the one of `EgressRequest`. An answer longer than `maxBytes` is an error, unless the status is enough.
 */
export function egressFetch(send: EgressSender, { maxBytes, statusOnly = false }: { maxBytes: number; statusOnly?: boolean }): Fetch {
  return async (input, init: RequestInit & { tls?: { ca?: unknown } } = {}) => {
    const ca = init.tls?.ca;
    if (input instanceof Request || (init.body != null && typeof init.body !== "string") || (ca !== undefined && typeof ca !== "string")) {
      throw new TypeError("unsupported request");
    }
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const written = basicOf(url);
    if (written && !headers.has("authorization")) headers.set("authorization", written);
    const answer = await send({
      url,
      method: init.method ?? "GET",
      // The two that `fetch` adds by itself: some services refuse a request without a user agent.
      headers: { "user-agent": `Bun/${Bun.version}`, accept: "*/*", ...(statusOnly ? {} : { "accept-encoding": "identity" }), ...Object.fromEntries(headers) },
      ...(typeof init.body === "string" ? { body: init.body } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      ...(ca ? { ca } : {}),
      statusOnly,
      timeoutMs: TIMEOUT_MS,
      maxBytes,
      allowPrivate: false,
    }).catch((error: unknown) => {
      // What the socket said, as it is with `fetch`: callers read its code.
      throw error instanceof EgressError && error.cause ? error.cause : error;
    });
    if (init.redirect !== "manual" && REDIRECTS.has(answer.status) && answer.headers.location !== undefined) {
      throw Object.assign(new Error("a redirect is not followed"), { code: "UnexpectedRedirect" });
    }
    if (answer.truncated && !statusOnly) throw new Error("the answer is too long");
    // Read as it is, it would pass for an answer with nothing in it.
    if (!statusOnly && (answer.headers["content-encoding"] ?? "identity") !== "identity") throw new Error("the answer is encoded");
    const type = answer.headers["content-type"];
    return new Response(answer.body.length === 0 ? null : new Uint8Array(answer.body), { status: answer.status, headers: type ? { "content-type": type } : {} });
  };
}
