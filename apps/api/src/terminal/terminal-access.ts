import { AppException } from "../common/app-exception";
import { presentedApiKey } from "../auth/api-key-policy";
import { getAuth, refreshForRequest } from "../auth/auth-provider";
import type { AuthService, AuthSession } from "../auth/auth.service";
import { rethrowAuthError } from "../auth/database-outage";
import { authDatabaseReachable } from "../auth/db";
import type { TerminalPrincipal } from "./terminal-auth";

/**
 * Whether the person who opened a terminal may still use it.
 *
 * `authorizeTerminal` decides at the upgrade; a terminal then stays open for days. This asks again
 * while it is open: on every sweep of the gateway, and at once when a membership ends.
 */

/**
 * The close code for a terminal its person may no longer use. Private to pdmux, like the relay's
 * 4001. Not 1008: that is also what a socket that reads too slowly gets, and a browser must connect
 * again after that one. After this one it tries once more, then says why
 * (`apps/web/src/lib/dashboard/terminal-relay.ts`).
 */
export const ACCESS_ENDED_CLOSE = 4403;
export const ACCESS_ENDED_REASON = "access ended";

/**
 * `unknown`: nothing answered. ⚠ A TERMINAL OUTLIVES THE DATABASE, AND THIS MUST NOT CHANGE THAT. Only
 * a definite no ends one; the next sweep asks again.
 */
export type TerminalAccess = "held" | "ended" | "unknown";

/** Whether a failed check says no, rather than that it could not be made. */
export function refusesAccess(error: unknown): boolean {
  return error instanceof AppException && [401, 403, 404].includes(error.statusCode);
}

/** What of an upgrade request says who asks. Kept in memory for as long as the terminal is open. */
export function credentialsOf(headers: Headers): Headers {
  const kept = new Headers();
  for (const name of ["cookie", "authorization", "x-api-key"]) {
    const value = headers.get(name);
    if (value !== null) kept.set(name, value);
  }
  return kept;
}

/**
 * The session behind those credentials now, or null when it is gone.
 *
 * ⚠ IT DOES NOT EXTEND THE SESSION. `AuthService.session` does, as for any request of the person's;
 * asked every half minute for an open terminal it would keep a login alive that the automatic logout
 * should end. The service has no such read (it is PodoKit's file), so a login is looked up here.
 */
export async function sessionBehind(auth: Pick<AuthService, "session">, credentials: Headers): Promise<AuthSession | null> {
  if (presentedApiKey(credentials) !== null) {
    return auth.session(new Request("http://localhost/terminal/ws", { headers: credentials }));
  }
  await refreshForRequest();
  return getAuth().api.getSession({ headers: credentials, query: { disableRefresh: true } }).then(
    (session) => session as AuthSession | null,
    (error: unknown) => rethrowAuthError(error, authDatabaseReachable),
  );
}

/**
 * ⚠ ASKED OF THE TERMINAL'S OWN SCOPE, NOT OF THE ORGANIZATION THE LOGIN HAS OPEN NOW. Somebody in two
 * organizations switches between them with terminals of both on the screen, and being taken out of one
 * must not end the terminals of the other or of their own hosts.
 */
export async function terminalAccess(
  principal: Pick<TerminalPrincipal, "userId" | "scopeId">,
  session: () => Promise<AuthSession | null>,
  isMember: (userId: string, organizationId: string) => Promise<boolean>,
): Promise<TerminalAccess> {
  try {
    const now = await session();
    if (!now || String(now.user.id) !== principal.userId) return "ended";
    if (principal.scopeId === `personal:${principal.userId}`) return "held";
    return (await isMember(principal.userId, principal.scopeId)) ? "held" : "ended";
  } catch (error) {
    return refusesAccess(error) ? "ended" : "unknown";
  }
}
