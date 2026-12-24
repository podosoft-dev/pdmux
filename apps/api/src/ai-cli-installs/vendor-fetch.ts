import { AppException } from "../common/app-exception";

/** The only places anything is asked of, and the only ones a host is told to fetch from. ⚠ CODE, NEVER A SETTING. */
export const VENDOR_HOSTS: ReadonlySet<string> = new Set(["downloads.claude.ai", "releases.openai.com", "registry.npmjs.org"]);
/** The largest list or signature that is read. The largest known one is under 100 KB. */
export const VENDOR_ANSWER_MAX = 2 * 1024 * 1024;
/** Two rounds of requests have to end before the web proxy gives up after 30 s. */
const TIMEOUT_MS = 10_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Why a version was not stored. `reason` is a word of ours, never the vendor's text. */
export function notVerified(reason: string): AppException {
  return new AppException("AI_CLI_NOT_VERIFIED", "The vendor's files could not be verified, so nothing was saved", 502, { reason });
}
export function unreachable(): AppException {
  return new AppException("AI_CLI_SOURCE_UNREACHABLE", "The vendor could not be reached from this server", 502);
}

/** Small reads from the vendors: https, one of `VENDOR_HOSTS`, no redirect, a time limit and a size limit. */
export class VendorReader {
  constructor(private readonly fetcher: Fetch = (url, init) => fetch(url, init), private readonly timeoutMs = TIMEOUT_MS) {}

  /** The body, or null when the vendor has no such file. */
  async read(url: string): Promise<Buffer | null> {
    return this.asked(url, {}, async (response) => {
      if (response.status === 404) return null;
      if (response.status !== 200 || !response.body) throw unreachable();
      const parts: Uint8Array[] = [];
      let bytes = 0;
      for await (const part of response.body as unknown as AsyncIterable<Uint8Array>) {
        bytes += part.byteLength;
        if (bytes > VENDOR_ANSWER_MAX) throw notVerified("answer-too-large");
        parts.push(part);
      }
      return Buffer.concat(parts);
    });
  }

  /** How many bytes a file has, from one byte of it: the registry answers a HEAD without a length. */
  async size(url: string): Promise<number> {
    return this.asked(url, { range: "bytes=0-0" }, async (response) => {
      const told = response.status === 206 ? /^bytes 0-0\/(\d{1,15})$/.exec(response.headers.get("content-range") ?? "")?.[1]
        : response.status === 200 ? response.headers.get("content-length") : null;
      if (response.status !== 206 && response.status !== 200) throw response.status === 404 ? notVerified("file-missing") : unreachable();
      const size = Number(told ?? NaN);
      if (!Number.isSafeInteger(size) || size <= 0) throw notVerified("size-unknown");
      return size;
    });
  }

  private async asked<T>(url: string, headers: Record<string, string>, take: (response: Response) => Promise<T>): Promise<T> {
    const { protocol, hostname, port, username } = new URL(url);
    if (protocol !== "https:" || port !== "" || username !== "" || !VENDOR_HOSTS.has(hostname)) throw notVerified("address");
    let response: Response | null = null;
    try {
      response = await this.fetcher(url, { headers, redirect: "manual", signal: AbortSignal.timeout(this.timeoutMs) });
      // ⚠ NOT FOLLOWED, whereto it may point: the vendors answer these addresses themselves.
      if (response.status >= 300 && response.status < 400) throw notVerified("redirect");
      return await take(response);
    } catch (error) {
      if (error instanceof AppException) throw error;
      throw unreachable();
    } finally {
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
    }
  }
}
