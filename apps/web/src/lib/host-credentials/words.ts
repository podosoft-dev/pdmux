/** What is said for a credential's error codes, chosen by code and never by the server's text. */
import { ApiError } from "@podosoft/podokit-api-client";
import type { HostCredentialField } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { errorCode } from "#lib/dashboard/api.js";

export function credentialWords(code: string, t: Messages): string {
  return (t.hostCredentials.errors as Record<string, string>)[code] ?? t.hostCredentials.errors.other;
}

/** Why a credential stands on a host as it does: some codes say something else there than of a request or a delivery. */
export function hostWords({ code, state }: { code: string; state: string }, t: Messages): string {
  if (code === "CREDENTIAL_INVALID") return t.hostCredentials.row.refused;
  if (code === "CREDENTIAL_NO_ANSWER" && state === "withdrawing") return t.hostCredentials.row.notRemoved;
  return credentialWords(code, t);
}

function listed(details: unknown, key: string): string[] {
  const list = typeof details === "object" && details !== null ? (details as Record<string, unknown>)[key] : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry: unknown) => {
    if (typeof entry === "string") return [entry];
    const label = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>).label : undefined;
    return typeof label === "string" ? [label] : [];
  });
}

/** Why a request about credentials failed, with the hosts or the tags the answer names. */
export function credentialFailure(cause: unknown, t: Messages): string {
  const code = errorCode(cause);
  const details = cause instanceof ApiError ? cause.details : undefined;
  const [hosts, tags] = [listed(details, "hosts"), listed(details, "tags")];
  if (code === "CREDENTIAL_LIMIT" && hosts.length > 0) return fmt(t.hostCredentials.hostsFull, { hosts: hosts.join(", ") });
  if (code === "TAG_GRANTS_CREDENTIALS" && tags.length > 0) return fmt(t.hostCredentials.tagRefused, { tags: tags.join(", ") });
  return credentialWords(code, t);
}

/** The server's judgement of each field, for the form that sent them. */
export function refusedFields(cause: unknown): Partial<Record<HostCredentialField, string>> {
  const details = cause instanceof ApiError && cause.code === "CREDENTIAL_INVALID" ? cause.details : undefined;
  const problems = typeof details === "object" && details !== null ? (details as { problems?: unknown }).problems : undefined;
  if (!Array.isArray(problems)) return {};
  return Object.fromEntries((problems as { field: HostCredentialField; code: string }[]).map(({ field, code }) => [field, code]));
}
