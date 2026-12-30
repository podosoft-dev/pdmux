import { lookup as dnsLookup } from "node:dns/promises";
import http, { type IncomingHttpHeaders } from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";

/**
 * The one way a workflow reaches another server: an `http.request` through a connection.
 *
 * ⚠ THE ADDRESS CHECKED IS THE ADDRESS CONNECTED TO. Resolving a name, checking it and
 * then handing the URL to `fetch` resolves it twice, and a name that answers a public
 * address the first time and `127.0.0.1` the second (DNS rebinding) gets through. Here
 * the request's own `lookup` hands the socket exactly the addresses that were checked,
 * while the URL keeps its host name, so TLS still verifies the certificate against it.
 *
 * ⚠ NO REDIRECT IS FOLLOWED. A 3xx is the answer, `location` and all; following one is
 * a second request to wherever the first server said, which is the thing a connection
 * exists to rule out.
 */

export type EgressCode =
  | "HTTP_PRIVATE_ADDRESS"
  | "HTTP_HOST_NOT_FOUND"
  | "HTTP_CONNECT_FAILED"
  | "HTTP_TIMEOUT"
  | "HTTP_FAILED";

export class EgressError extends Error {
  constructor(
    readonly code: EgressCode,
    message: string,
    /** Whether any of the request may have reached the server. */
    readonly sent: boolean,
    /** What the socket said, for a caller that names the reason itself. */
    cause?: Error,
  ) {
    super(message, { cause });
  }
}

export interface EgressRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  /** Closes the connection when it is aborted, for a caller with a clock of its own. */
  signal?: AbortSignal;
  /**
   * For a caller that wants to know whether it arrived: a 2xx is the answer once its headers are here, with no
   * body, and any other body ends where it breaks off or after `REASON_MS`. Waiting for the end of a 2xx would call a request that
   * the server has taken a failure when its body never ends, and the caller would send it again.
   */
  statusOnly?: boolean;
  /** PEM of the only authority to trust, in place of the system's. */
  ca?: string;
  maxBytes: number;
  /** An internal connection: private and loopback addresses are allowed. */
  allowPrivate: boolean;
}

export interface EgressResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  truncated: boolean;
  /** The address the socket was given, for the audit. */
  address: string;
}

export type EgressSender = (request: EgressRequest) => Promise<EgressResponse>;

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type AddressResolver = (hostname: string) => Promise<ResolvedAddress[]>;

const systemResolver: AddressResolver = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => ({ address: entry.address, family: entry.family === 6 ? 6 : 4 }));

// ---------------------------------------------------------------- addresses

function ipv4Number(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/** Non-public IPv4 space (RFC 6890 and friends): `[network, prefix]`. */
const IPV4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function ipv4Blocked(address: string): boolean {
  const value = ipv4Number(address);
  if (value === null) return true;
  return IPV4_BLOCKED.some(([network, prefix]) => {
    const base = ipv4Number(network) ?? 0;
    const size = 2 ** (32 - prefix);
    return value >= base && value < base + size;
  });
}

/** An IPv6 address as eight 16-bit groups, or null. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase().replace(/%.*$/, "");
  const embedded = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (embedded?.[1]) {
    const value = ipv4Number(embedded[1]);
    if (value === null) return null;
    text = `${text.slice(0, -embedded[1].length)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"), ...tail];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

/** Non-public IPv6 space: `[groups of the network, prefix]`. */
const IPV6_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ["::", 96], // unspecified, loopback and IPv4-compatible
  ["::ffff:0:0", 96], // IPv4-mapped: the IPv4 address is what is reached
  ["64:ff9b:1::", 48], // NAT64 with a prefix of one network
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments, Teredo included
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, which embeds an IPv4 address
  ["fc00::", 7], // unique local
  ["fe80::", 10], ["fec0::", 10], // link and site local
  ["ff00::", 8], // multicast
];

/** The well-known NAT64 prefix, 64:ff9b::/96 (RFC 6052). */
const NAT64 = [0x64, 0xff9b, 0, 0, 0, 0] as const;

function ipv6Blocked(address: string): boolean {
  const groups = ipv6Groups(address);
  if (!groups) return true;
  // Behind DNS64 every IPv4-only name resolves to one of these: the IPv4 address in it is what is reached.
  if (NAT64.every((group, index) => groups[index] === group)) {
    const [high, low] = [groups[6] ?? 0, groups[7] ?? 0];
    return ipv4Blocked([high >> 8, high & 0xff, low >> 8, low & 0xff].join("."));
  }
  return IPV6_BLOCKED.some(([network, prefix]) => {
    const base = ipv6Groups(network);
    if (!base) return false;
    for (let bit = 0; bit < prefix; bit += 16) {
      const take = Math.min(16, prefix - bit);
      const mask = take === 16 ? 0xffff : (0xffff << (16 - take)) & 0xffff;
      const index = bit / 16;
      if (((groups[index] ?? 0) & mask) !== ((base[index] ?? 0) & mask)) return false;
    }
    return true;
  });
}

/** Whether `address` is outside the public internet: loopback, private, link-local, reserved. */
export function isNonPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return ipv4Blocked(address);
  if (family === 6) return ipv6Blocked(address);
  return true;
}

// ---------------------------------------------------------------- sending

const CONNECT_FAILURES = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "ENOTFOUND", "ETIMEDOUT"]);

/** Resolves `hostname` and refuses it unless every address it has may be reached. */
export async function checkedAddresses(hostname: string, allowPrivate: boolean, resolve: AddressResolver = systemResolver): Promise<ResolvedAddress[]> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  let addresses: ResolvedAddress[];
  if (isIP(bare)) {
    addresses = [{ address: bare, family: isIP(bare) === 6 ? 6 : 4 }];
  } else {
    try {
      addresses = await resolve(bare);
    } catch {
      throw new EgressError("HTTP_HOST_NOT_FOUND", `${bare} did not resolve`, false);
    }
  }
  if (addresses.length === 0) throw new EgressError("HTTP_HOST_NOT_FOUND", `${bare} did not resolve`, false);
  // ⚠ ALL OR NOTHING. A name with one public and one private answer is refused, not
  // trimmed: which one a client would have used is exactly what an attacker chooses.
  if (!allowPrivate && addresses.some((entry) => isNonPublicAddress(entry.address))) {
    throw new EgressError("HTTP_PRIVATE_ADDRESS", `${bare} resolves to a private or reserved address; only an internal connection may call it`, false);
  }
  return addresses;
}

/** How long a body nobody reads may take before its connection is closed. `maxBytes` bounds it as well. */
const UNREAD_BODY_MS = 5_000;
/** How long the body of a refusal is waited for: it may hold the reason, and the status is known without it. */
const REASON_MS = 1_500;

/** A `lookup` that answers with the checked addresses and nothing else. */
function pinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  return ((_hostname: string, options: { all?: boolean } | number | undefined, callback: (error: Error | null, address: unknown, family?: number) => void) => {
    const all = typeof options === "object" && options !== null && options.all === true;
    const first = addresses[0];
    if (all) callback(null, addresses.map((entry) => ({ address: entry.address, family: entry.family })));
    else if (first) callback(null, first.address, first.family);
    else callback(new Error("no address"), "", 4);
  }) as unknown as LookupFunction;
}

/**
 * Sends one request to the checked address and reads at most `maxBytes` of the answer.
 * Past the cap the socket is closed and the response is marked truncated.
 */
export function createEgressSender(resolve: AddressResolver = systemResolver): EgressSender {
  return async (request) => {
    const addresses = await checkedAddresses(request.url.hostname, request.allowPrivate, resolve);
    const client = request.url.protocol === "https:" ? https : http;
    const body = request.body === undefined ? undefined : Buffer.from(request.body, "utf8");
    return new Promise<EgressResponse>((settle, reject) => {
      let connected = false;
      let done = false;
      /** Answers with what has arrived, for a caller that asked for the status. */
      let settleBroken: (() => void) | null = null;
      const finish = (result: EgressResponse | EgressError): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (result instanceof EgressError) reject(result);
        else settle(result);
      };
      const outgoing = client.request({
        protocol: request.url.protocol,
        hostname: request.url.hostname.replace(/^\[|\]$/g, ""),
        port: request.url.port || undefined,
        path: `${request.url.pathname}${request.url.search}`,
        method: request.method,
        headers: { ...request.headers, ...(body ? { "content-length": String(body.length) } : {}) },
        lookup: pinnedLookup(addresses),
        ...(request.signal ? { signal: request.signal } : {}),
        ...(request.ca ? { ca: request.ca } : {}),
        // A pooled socket may be to an address this request did not check.
        agent: false,
      }, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        const answered = (): void => finish({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks), truncated, address: outgoing.socket?.remoteAddress ?? addresses[0]?.address ?? "" });
        if (request.statusOnly) {
          settleBroken = answered;
          const taken = response.statusCode !== undefined && response.statusCode >= 200 && response.statusCode < 300;
          const over = setTimeout(() => { answered(); outgoing.destroy(); }, taken ? UNREAD_BODY_MS : REASON_MS);
          response.on("close", () => clearTimeout(over));
          response.on("error", () => clearTimeout(over));
          if (taken) {
            answered();
            // Read on rather than cut at once: a server may still be at work on what it was sent.
            response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > request.maxBytes) outgoing.destroy(); });
            return;
          }
        }
        response.on("data", (chunk: Buffer) => {
          if (truncated) return;
          const room = request.maxBytes - size;
          if (chunk.length > room) {
            chunks.push(chunk.subarray(0, room));
            size = request.maxBytes;
            truncated = true;
            response.destroy();
            answered();
            return;
          }
          chunks.push(chunk);
          size += chunk.length;
        });
        response.on("end", answered);
        response.on("error", (error: Error) => settleBroken ? settleBroken() : finish(new EgressError("HTTP_FAILED", error.message, true)));
      });
      outgoing.on("socket", (socket) => {
        socket.once("connect", () => { connected = true; });
      });
      outgoing.on("error", (error: NodeJS.ErrnoException) => {
        // A connection lost inside the body is reported here as well.
        if (settleBroken) {
          settleBroken();
          return;
        }
        const code = error.code ?? "";
        // A refused connection or a certificate that does not match: nothing was sent.
        const tls = code.startsWith("ERR_TLS") || code.includes("CERT") || code.startsWith("SELF_SIGNED") || code.startsWith("UNABLE_TO");
        if (tls || (!connected && CONNECT_FAILURES.has(code))) {
          finish(new EgressError("HTTP_CONNECT_FAILED", `${code || "connect"}: ${error.message}`, false, error));
          return;
        }
        finish(new EgressError("HTTP_FAILED", `${code || "error"}: ${error.message}`, connected, error));
      });
      const timer = setTimeout(() => {
        finish(new EgressError("HTTP_TIMEOUT", `No answer within ${request.timeoutMs} ms`, connected));
        outgoing.destroy();
      }, request.timeoutMs);
      if (body) outgoing.write(body);
      outgoing.end();
    });
  };
}
