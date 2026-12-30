/**
 * What the page of one secret request asks the API and what it makes of the answers (docs/CONTRACTS.md C12).
 *
 * ⚠ A VALUE GOES INTO ONE BODY AND NOWHERE ELSE. Nothing here keeps it, logs it or puts it into an address, and
 * the words of a refusal are never read: only its code and the parts of `details` named below.
 */
import {
  SECRET_REQUEST_STATES,
  type NewWebhook,
  type SecretRequestChoices,
  type SecretRequestKind,
  type SecretRequestState,
  type SecretRequestStored,
  type SecretRequestView,
  type SecretValueProblem,
} from "@pdmux/core";

/** Why there is no request to show. */
export type ReadProblem = "not-found" | "person-required" | "not-admin" | "server-admin" | "signed-out" | "limit" | "unavailable" | "unreachable";
export type ReadOutcome = { kind: "request"; view: SecretRequestView } | { kind: ReadProblem };

/** Why a value was not stored, or that it was. `refresh`: the request is not what the page showed, so it is read again. */
export type StoreOutcome =
  | { kind: "stored"; stored: SecretRequestStored }
  | { kind: "closed"; state: Exclude<SecretRequestState, "waiting"> }
  | { kind: "value"; field: string; problem: PageProblem }
  | { kind: "unconfirmed" | "changed" | "connection" | "invalid" | "refresh" }
  | { kind: "refused"; refusal: KindRefusal }
  | { kind: ReadProblem };

/**
 * The refusals a kind adds of its own (C12, C12-1). After each the request still waits. Their words are under
 * `secretRequest.failure`.
 */
const KIND_REFUSALS = {
  TARGET_NAME_TAKEN: "targetNameTaken",
  TARGET_SECRET_REQUIRED: "targetSecretRequired",
  VM_PROVIDER_AUTH_FAILED: "vmAuth",
  VM_PROVIDER_FORBIDDEN: "vmForbidden",
  VM_PROVIDER_REQUEST_FAILED: "vmRequest",
  VM_PROVIDER_UNAVAILABLE: "vmUnavailable",
  VM_PROVIDER_TIMEOUT: "vmTimeout",
  VM_PROVIDER_TLS_FAILED: "vmTls",
  VM_PROVIDER_ADDRESS_PRIVATE: "vmPrivate",
  VM_PROVIDER_NAME_TAKEN: "vmNameTaken",
  CLOUDFLARE_REQUEST_FAILED: "cloudflareRefused",
  CLOUDFLARE_UNAVAILABLE: "cloudflareUnavailable",
  CLOUDFLARE_ZONE_INVALID: "cloudflareZone",
  CLOUDFLARE_DOMAIN_INVALID: "cloudflareDomain",
  CLOUDFLARE_POLICY_INVALID: "cloudflarePolicy",
  CLOUDFLARE_IN_USE: "cloudflareInUse",
  VM_PROVIDER_UNCONFIRMED: "hostsUnconfirmed",
  CREDENTIAL_LIMIT: "credentialLimit",
} as const;
export type KindRefusal = (typeof KIND_REFUSALS)[keyof typeof KIND_REFUSALS];

export type ChoicesOutcome = { kind: "choices"; choices: SecretRequestChoices } | Exclude<StoreOutcome, { kind: "stored" }>;

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export const requestPath = (id: string): string => `/api/secret-requests/${encodeURIComponent(id)}`;

interface Refusal {
  code: string;
  details: Record<string, unknown>;
}

async function refusalOf(response: Response): Promise<Refusal> {
  try {
    const body = (await response.json()) as { error?: { code?: unknown; details?: unknown } };
    const details = body.error?.details;
    return {
      code: typeof body.error?.code === "string" ? body.error.code : "",
      details: details && typeof details === "object" ? (details as Record<string, unknown>) : {},
    };
  } catch {
    return { code: "", details: {} };
  }
}

/** The refusals both routes share; null for any other. */
function sharedProblem(status: number, code: string): ReadProblem | null {
  if (code === "SECRET_REQUESTS_UNAVAILABLE") return "unavailable";
  if (status === 401) return "signed-out";
  if (status === 403 && code === "SECRET_REQUEST_PERSON_REQUIRED") return "person-required";
  if (status === 403 && code === "FLEET_ADMIN_REQUIRED") return "not-admin";
  if (status === 403 && code === "ADMIN_REQUIRED") return "server-admin";
  if (status === 404) return "not-found";
  if (status === 429) return "limit";
  return null;
}

export async function readSecretRequest(fetcher: Fetcher, id: string): Promise<ReadOutcome> {
  try {
    const response = await fetcher(requestPath(id), { cache: "no-store" });
    if (response.ok) return { kind: "request", view: (await response.json()) as SecretRequestView };
    const { code } = await refusalOf(response);
    return { kind: sharedProblem(response.status, code) ?? "unreachable" };
  } catch {
    return { kind: "unreachable" };
  }
}

/** What the page has words for. */
const PROBLEMS = ["empty", "line-break", "characters", "too-long", "too-short", "not-url", "private-address"] as const satisfies readonly SecretValueProblem[];
type PageProblem = (typeof PROBLEMS)[number];

function post(fetcher: Fetcher, path: string, body: object): Promise<Response> {
  return fetcher(path, {
    method: "POST",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** What a refusal of either route that takes values says. */
async function refused(response: Response): Promise<Exclude<StoreOutcome, { kind: "stored" }>> {
  const { code, details } = await refusalOf(response);
  if (code === "SECRET_REQUEST_CLOSED") {
    const state = SECRET_REQUEST_STATES.find((one) => one === details.state);
    return state && state !== "waiting" ? { kind: "closed", state } : { kind: "refresh" };
  }
  if (code === "SECRET_REQUEST_ADDRESS_UNCONFIRMED") return { kind: "unconfirmed" };
  if (code === "SECRET_REQUEST_CHANGED") return { kind: "changed" };
  if (code === "SECRET_VALUE_INVALID") {
    const problem = PROBLEMS.find((one) => one === details.problem);
    return problem ? { kind: "value", field: String(details.field ?? ""), problem } : { kind: "invalid" };
  }
  if (code === "CONNECTION_INVALID") return { kind: "connection" };
  if (code === "VALIDATION_ERROR") return { kind: "invalid" };
  if (Object.hasOwn(KIND_REFUSALS, code)) return { kind: "refused", refusal: KIND_REFUSALS[code as keyof typeof KIND_REFUSALS] };
  return { kind: sharedProblem(response.status, code) ?? "unreachable" };
}

/** `shown`: the request as the person sees it. Its digest goes along, so that nothing is stored for any other. */
export async function storeSecretValue(
  fetcher: Fetcher,
  shown: Pick<SecretRequestView, "id" | "digest">,
  values: Record<string, string>,
  addressConfirmed: boolean,
): Promise<StoreOutcome> {
  try {
    const response = await post(fetcher, `${requestPath(shown.id)}/value`, { values, digest: shown.digest, ...(addressConfirmed ? { addressConfirmed } : {}) });
    if (response.ok) return { kind: "stored", stored: (await response.json()) as SecretRequestStored };
    return await refused(response);
  } catch {
    return { kind: "unreachable" };
  }
}

/** What the token that was entered can reach. Nothing is stored by asking. */
export async function readChoices(fetcher: Fetcher, id: string, values: Record<string, string>): Promise<ChoicesOutcome> {
  try {
    const response = await post(fetcher, `${requestPath(id)}/choices`, { values });
    if (response.ok) return { kind: "choices", choices: (await response.json()) as SecretRequestChoices };
    return await refused(response);
  } catch {
    return { kind: "unreachable" };
  }
}

/**
 * The address and signing secret on the screen after an answer to a press. ⚠ They come once: no later answer, a
 * refusal of a second press least of all, takes them away.
 */
export function keptWebhook(shown: NewWebhook | null, answer: StoreOutcome): NewWebhook | null {
  return shown ?? (answer.kind === "stored" ? (answer.stored.webhook ?? null) : null);
}

/** The kinds that have their screen here. A new one is added with its screen. */
const SHOWN_KINDS: readonly string[] = [
  "http-connection-header",
  "notification-target",
  "vm-provider",
  "cloudflare-token",
  "host-credential",
  "workflow-webhook",
] satisfies SecretRequestKind[];

/** Whether the value may be sent: every field has text, and an address that is not the official one was confirmed. */
export function canSave(view: SecretRequestView, values: Record<string, string>, confirmed: boolean): boolean {
  if (view.state !== "waiting") return false;
  // ⚠ ONLY A KIND THE PAGE CAN SHOW: what a press answers may be shown once or lost.
  if (!SHOWN_KINDS.includes(view.detail.kind)) return false;
  if (view.addressCheck === "not-official" && !confirmed) return false;
  return view.fields.every((field) => (values[field.name] ?? "") !== "");
}
