/**
 * What the page of one secret request asks the API and what it makes of the answers (docs/CONTRACTS.md C12).
 *
 * ⚠ A VALUE GOES INTO ONE BODY AND NOWHERE ELSE. Nothing here keeps it, logs it or puts it into an address, and
 * the words of a refusal are never read: only its code and the parts of `details` named below.
 */
import {
  SECRET_REQUEST_STATES,
  type SecretRequestState,
  type SecretRequestStored,
  type SecretRequestView,
  type SecretValueProblem,
} from "@pdmux/core";

/** Why there is no request to show. */
export type ReadProblem = "not-found" | "person-required" | "not-admin" | "signed-out" | "limit" | "unavailable" | "unreachable";
export type ReadOutcome = { kind: "request"; view: SecretRequestView } | { kind: ReadProblem };

/** Why a value was not stored, or that it was. `refresh`: the request is not what the page showed, so it is read again. */
export type StoreOutcome =
  | { kind: "stored"; stored: SecretRequestStored }
  | { kind: "closed"; state: Exclude<SecretRequestState, "waiting"> }
  | { kind: "value"; field: string; problem: PageProblem }
  | { kind: "unconfirmed" | "changed" | "connection" | "invalid" | "refresh" }
  | { kind: ReadProblem };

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
const PROBLEMS = ["empty", "line-break", "characters", "too-long"] as const satisfies readonly SecretValueProblem[];
type PageProblem = (typeof PROBLEMS)[number];

/** `shown`: the request as the person sees it. Its digest goes along, so that nothing is stored for any other. */
export async function storeSecretValue(
  fetcher: Fetcher,
  shown: Pick<SecretRequestView, "id" | "digest">,
  values: Record<string, string>,
  addressConfirmed: boolean,
): Promise<StoreOutcome> {
  try {
    const response = await fetcher(`${requestPath(shown.id)}/value`, {
      method: "POST",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ values, digest: shown.digest, ...(addressConfirmed ? { addressConfirmed } : {}) }),
    });
    if (response.ok) return { kind: "stored", stored: (await response.json()) as SecretRequestStored };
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
    return { kind: sharedProblem(response.status, code) ?? "unreachable" };
  } catch {
    return { kind: "unreachable" };
  }
}

/** Whether the value may be sent: every field has text, and an address that is not the official one was confirmed. */
export function canSave(view: SecretRequestView, values: Record<string, string>, confirmed: boolean): boolean {
  if (view.state !== "waiting") return false;
  // ⚠ ONLY THE KIND THE PAGE CAN SHOW: `workflow-webhook` has no field, and its answer is shown once or lost.
  if (view.detail.kind !== "http-connection-header") return false;
  if (view.addressCheck === "not-official" && !confirmed) return false;
  return view.fields.every((field) => (values[field.name] ?? "") !== "");
}
