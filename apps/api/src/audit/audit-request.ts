import { isAPIError } from "better-auth/api";
import type { AuditEntry } from "./audit-events";

export interface AuditUser {
  id: string;
  name?: string | null;
  email?: string | null;
}

/** The actor fields of an entry. */
export function who(user: AuditUser | null | undefined): Pick<AuditEntry, "actorId" | "actorName" | "actorEmail"> {
  return {
    actorId: user?.id ?? null,
    actorName: user?.name ?? null,
    actorEmail: user?.email ?? null,
  };
}

// After hooks run for failed requests too, with the APIError the endpoint threw
// in ctx.context.returned. Redirects are APIErrors as well: a 3xx status, and an
// `error` query parameter on the location when the redirect reports a failure.
export function failed(returned: unknown): boolean {
  if (!isAPIError(returned)) return false;
  if (returned.statusCode >= 400) return true;
  const location = new Headers(returned.headers).get("location");
  if (!location) return false;
  try {
    return new URL(location, "http://localhost").searchParams.has("error");
  } catch {
    return false;
  }
}
