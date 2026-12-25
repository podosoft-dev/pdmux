import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import { canSave, keptWebhook, readChoices, readSecretRequest, storeSecretValue, type Fetcher } from "../src/lib/secret-requests/request";
import SecretRequest from "../src/lib/secret-requests/secret-request.svelte";
import { deadline, shortTime, shownAddress } from "../src/lib/secret-requests/shown";
import { load } from "../src/routes/(app)/secret-requests/[id]/+page.server";
import { APP_NON_INDEXABLE_PATHS } from "../src/lib/server/non-indexable-paths";
import { CHOICES, DIGEST, ended, ID, NEW_WEBHOOK, refusal, stored, unofficial, view, webhook } from "./secret-request-ui/answers";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown }, url: new URL("http://localhost/") }));
vi.mock("$app/state", () => ({ page }));

const answering = (status: number, body: string): Fetcher => async () => new Response(body, { status, headers: { "Content-Type": "application/json" } });
const down: Fetcher = async () => {
  throw new TypeError("Failed to fetch");
};

type Event = Parameters<typeof load>[0];
function event(user: object | null, fetcher: Fetcher): { event: Event; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  return {
    headers,
    event: {
      locals: { user },
      url: new URL(`http://pdmux.test/secret-requests/${ID}`),
      params: { id: ID },
      fetch: fetcher,
      setHeaders: (set: Record<string, string>) => Object.assign(headers, set),
    } as unknown as Event,
  };
}

describe("[TC-PDMCP-545] the page of a secret request is loaded for the person signed in", () => {
  it("sends a person who is not signed in to sign in, and back to this request", async () => {
    const asked = vi.fn(down);
    const one = event(null, asked);
    await expect(load(one.event)).rejects.toMatchObject({ status: 303, location: `/login?redirect=${encodeURIComponent(`/secret-requests/${ID}`)}` });
    expect(asked).not.toHaveBeenCalled();
    expect(one.headers).toEqual({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  });

  it("does the same for a session the API no longer takes", async () => {
    const answer = refusal(401, "AUTH_REQUIRED");
    await expect(load(event({ id: "u1" }, answering(answer.status, answer.body)).event)).rejects.toMatchObject({ status: 303 });
  });

  it("is never stored or passed on as a referrer", async () => {
    const asked = vi.fn(answering(200, JSON.stringify(view())));
    const one = event({ id: "u1" }, asked);
    await expect(load(one.event)).resolves.toEqual({ requestId: ID, outcome: { kind: "request", view: view() } });
    expect(asked.mock.calls[0]?.[0]).toBe(`/api/secret-requests/${ID}`);
    expect(one.headers).toEqual({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    expect(APP_NON_INDEXABLE_PATHS).toContain("/secret-requests");
  });

  it.each([
    [404, "SECRET_REQUEST_NOT_FOUND", "not-found"],
    [403, "SECRET_REQUEST_PERSON_REQUIRED", "person-required"],
    [403, "FLEET_ADMIN_REQUIRED", "not-admin"],
    [404, "SECRET_REQUESTS_UNAVAILABLE", "unavailable"],
    [429, "RATE_LIMITED", "limit"],
    [503, "BACKEND_UNAVAILABLE", "unreachable"],
  ])("tells %i %s apart as %s", async (status, code, kind) => {
    const answer = refusal(status, code);
    await expect(readSecretRequest(answering(answer.status, answer.body), ID)).resolves.toEqual({ kind });
  });

  it("says the server cannot be reached when nothing answers", async () => {
    await expect(readSecretRequest(down, ID)).resolves.toEqual({ kind: "unreachable" });
  });
});

describe("[TC-PDMCP-545] the value is sent in one body and read back from nowhere", () => {
  it("is in the body only, not in the address", async () => {
    const asked = vi.fn(answering(200, JSON.stringify(stored(true))));
    await expect(storeSecretValue(asked, view(), { value: "s3cret" }, false)).resolves.toEqual({ kind: "stored", stored: stored(true) });
    const [address, init] = asked.mock.calls[0] as unknown as [string, RequestInit];
    expect(address).toBe(`/api/secret-requests/${ID}/value`);
    expect(init).toMatchObject({ method: "POST", cache: "no-store", referrerPolicy: "no-referrer", body: JSON.stringify({ values: { value: "s3cret" }, digest: DIGEST }) });
  });

  it.each([
    [409, "SECRET_REQUEST_CLOSED", { state: "expired" }, { kind: "closed", state: "expired" }],
    [409, "SECRET_REQUEST_CLOSED", { state: "address-changed" }, { kind: "closed", state: "address-changed" }],
    [409, "SECRET_REQUEST_ADDRESS_UNCONFIRMED", undefined, { kind: "unconfirmed" }],
    [409, "SECRET_REQUEST_CHANGED", undefined, { kind: "changed" }],
    [400, "SECRET_VALUE_INVALID", { field: "value", problem: "line-break" }, { kind: "value", field: "value", problem: "line-break" }],
    [400, "VALIDATION_ERROR", undefined, { kind: "invalid" }],
    [400, "CONNECTION_INVALID", undefined, { kind: "connection" }],
  ])("reads the refusal %i %s", async (status, code, details, outcome) => {
    const answer = refusal(status, code, details);
    await expect(storeSecretValue(answering(answer.status, answer.body), view(), { value: "s3cret" }, false)).resolves.toEqual(outcome);
  });

  it("[TC-PDMCP-544] asks for an address that is not official to be confirmed first", () => {
    const values = { value: "s3cret" };
    expect(canSave(unofficial(), values, false)).toBe(false);
    expect(canSave(unofficial(), values, true)).toBe(true);
    expect(canSave(view(), values, false)).toBe(true);
    expect(canSave(view(), { value: "" }, true)).toBe(false);
    expect(canSave(ended("stored"), values, true)).toBe(false);
    // A kind the page has no screen for: nothing is pressed whose answer it would not show.
    expect(canSave(view({ fields: [], detail: { kind: "something-new" } as never }), {}, true)).toBe(false);
  });

  it("[TC-PDMCP-544] says the address was confirmed only when it was", async () => {
    const asked = vi.fn(answering(200, JSON.stringify(stored())));
    await storeSecretValue(asked, view(), { value: "s3cret" }, true);
    expect((asked.mock.calls[0] as unknown as [string, RequestInit])[1].body).toBe(JSON.stringify({ values: { value: "s3cret" }, digest: DIGEST, addressConfirmed: true }));
  });
});

describe("[TC-PDMCP-545] what the server draws before the page's code runs cannot send a value", () => {
  it("has a disabled field without a name, and a disabled button", () => {
    page.data = { locale: "en", messages: english };
    const { body } = render(SecretRequest, { props: { requestId: ID, initial: { kind: "request", view: view() } } });
    const input = /<input[^>]*>/.exec(body)?.[0] ?? "";
    expect(input).toContain('type="password"');
    expect(input).toContain('autocomplete="off"');
    expect(input).toContain("disabled");
    expect(input).not.toMatch(/\sname=/);
    expect(/<button[^>]*type="submit"[^>]*>/.exec(body)?.[0] ?? "").toContain("disabled");
    expect(body).toMatch(/<form method="post"/);
  });
});

describe("[TC-PDMCP-543] the address and the end as the page writes them", () => {
  it("keeps the last labels of a host together, and writes other letters as xn--", () => {
    expect(shownAddress("https://a.b.example.com:8443/x/y")).toEqual({ host: ["a.", "b.", "example.com:8443"], full: ["https://", "a.", "b.", "example.com:8443/", "x/", "y"] });
    expect(shownAddress("https://api.example.co.kr")).toEqual({ host: ["api.", "example.co.kr"], full: ["https://", "api.", "example.co.kr"] });
    expect(shownAddress("http://[::1]:8080/a/").host).toEqual(["[::1]:8080"]);
    expect(shownAddress("https://\u0430pi.github.com").full.join("")).toBe(`https://${new URL("https://\u0430pi.github.com").host}`);
    expect(shownAddress("not an address")).toEqual({ host: ["not an address"], full: ["not an address"] });
  });

  it("counts the minutes from the request's own times, and names the day only when it is another one", () => {
    const request = { createdAt: "2026-12-25T10:00:00.000Z", expiresAt: "2026-12-25T10:15:00.000Z" };
    const at = (time: string): number => Date.parse(time);
    expect(deadline(request, at("2026-12-25T10:00:00.000Z"), "en", "UTC")).toEqual({ minutes: 15, until: "10:15 AM" });
    expect(deadline(request, at("2026-12-25T10:10:30.000Z"), "en", "UTC").minutes).toBe(5);
    // A device's clock that is behind, or ahead, names no time the request does not have.
    expect(deadline(request, at("2026-12-25T09:00:00.000Z"), "en", "UTC").minutes).toBe(15);
    expect(deadline(request, at("2026-12-25T11:00:00.000Z"), "en", "UTC").minutes).toBe(1);
    expect(shortTime("2026-12-26T00:05:00.000Z", at("2026-12-25T23:55:00.000Z"), "en", "UTC")).toContain("Dec 26");
    expect(shortTime(request.expiresAt, at(request.createdAt), "en", "No/Such_Zone")).not.toContain("2026");
  });
});

describe("[TC-PDMCP-556] the answer with a new webhook is kept", () => {
  const made = { kind: "stored" as const, stored: { ...stored(true), webhook: NEW_WEBHOOK } };

  it("holds it through a refusal of a second press", () => {
    const shown = keptWebhook(null, made);
    expect(shown).toEqual(NEW_WEBHOOK);
    expect(keptWebhook(shown, { kind: "closed", state: "stored" })).toEqual(NEW_WEBHOOK);
    expect(keptWebhook(shown, { kind: "unreachable" })).toEqual(NEW_WEBHOOK);
    expect(keptWebhook(shown, { kind: "stored", stored: stored() })).toEqual(NEW_WEBHOOK);
    expect(keptWebhook(null, { kind: "closed", state: "stored" })).toBeNull();
  });

  it("is made by a press that sends no value", () => {
    expect(canSave(webhook(), {}, false)).toBe(true);
  });
});

describe("[TC-PDMCP-553] the token is sent in one body to ask what it reaches", () => {
  it("is in the body only", async () => {
    const asked = vi.fn(answering(200, JSON.stringify(CHOICES)));
    await expect(readChoices(asked, ID, { apiToken: "s3cret" })).resolves.toEqual({ kind: "choices", choices: CHOICES });
    const [address, init] = asked.mock.calls[0] as unknown as [string, RequestInit];
    expect(address).toBe(`/api/secret-requests/${ID}/choices`);
    expect(init).toMatchObject({ method: "POST", cache: "no-store", referrerPolicy: "no-referrer", body: JSON.stringify({ values: { apiToken: "s3cret" } }) });
  });

  it("reads a refusal as the value's route does", async () => {
    const answer = refusal(502, "CLOUDFLARE_REQUEST_FAILED");
    await expect(readChoices(answering(answer.status, answer.body), ID, { apiToken: "s3cret" })).resolves.toEqual({ kind: "refused", refusal: "cloudflareRefused" });
  });
});
