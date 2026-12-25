/**
 * Cloudflare for a test that asks nobody outside: the answers of `cloudflare.client.spec.ts` and `cloudflare.service.spec.ts`,
 * given only to what the API asks for: its own address, `Authorization: Bearer` with a token it knows, `GET`, and pages of at
 * most 50. ⚠ What it says to a wrong token is not measured; the client reads only that it is no success.
 */
export const CLOUDFLARE_ZONES = [
  { id: "zone-1", name: "example.com", account: { id: "account-1", name: "Example" } },
  { id: "zone-2", name: "example.org", account: { id: "account-2", name: "Other" } },
];
const POLICIES: Record<string, { id: string; name: string }[]> = {
  "account-1": [{ id: "policy-1", name: "Team members" }],
  "account-2": [{ id: "policy-2", name: "Everybody else" }],
};
/** The choice that goes together. */
export const CLOUDFLARE_CHOICE = { zoneId: "zone-1", baseDomain: "apps.example.com", accessPolicyId: "policy-1" };

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const refused = (status: number): Response => Response.json({ success: false, errors: [{ code: 1 }] }, { status });

export function fakeCloudflare(token: string): { fetch: typeof fetch; heard: string[] } {
  const heard: string[] = [];
  const answer: Fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const page = Number(url.searchParams.get("page"));
    heard.push(`${init?.method} ${url.origin}${url.pathname}`);
    if (url.origin !== "https://api.cloudflare.com" || !url.pathname.startsWith("/client/v4/")) throw new Error(`Not Cloudflare's: ${url.origin}`);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${token}`) return refused(403);
    if (init?.method !== "GET" || !(page >= 1) || !(Number(url.searchParams.get("per_page")) <= 50)) return refused(400);
    const account = /^\/client\/v4\/accounts\/([^/]+)\/access\/policies$/.exec(url.pathname)?.[1];
    const rows = url.pathname === "/client/v4/zones" ? CLOUDFLARE_ZONES : account ? POLICIES[account] : undefined;
    return rows ? Response.json({ success: true, result: page === 1 ? rows : [], result_info: { page, total_pages: 1 } }) : refused(404);
  };
  return { fetch: answer as typeof fetch, heard };
}

/** For a process of its own: everything else still goes out. */
export function answerForCloudflare(token: string): void {
  const real = globalThis.fetch;
  const { fetch: fake } = fakeCloudflare(token);
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) =>
    (new URL(input instanceof Request ? input.url : String(input)).hostname === "api.cloudflare.com" ? fake : real)(input, init), { preconnect: real.preconnect });
}
