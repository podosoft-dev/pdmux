import { apiKeyOfSession } from "./api-key-policy";

/**
 * The session column naming the app whose sign-in made the session. The server writes it when the phone's
 * sign-in creates the session (`mobile-auth.ts`); nothing a client sends sets or changes it (`input: false`),
 * and sessions made on the web or by the desktop leave it empty.
 */
export const SESSION_CLIENT_FIELD = "clientApp";

/** Whether an app's own sign-in made this session (the iOS app's `pdmux-ios` today), not the web's or the desktop's. */
export function signedInThroughApp(session: unknown): boolean {
  if (typeof session !== "object" || session === null) return false;
  const inner = (session as { session?: unknown }).session;
  if (typeof inner !== "object" || inner === null) return false;
  const client = (inner as Record<string, unknown>)[SESSION_CLIENT_FIELD];
  return typeof client === "string" && client !== "";
}

/**
 * Whether team sharing reaches this caller at all: a person signed in on the web (or the desktop, which keeps
 * to its own sync list). Never a key, PodoKit's or one Better Auth resolved, and never an app's session:
 * for them shares do not exist. No shared entry in a list, the same 404 as a resource that does not exist,
 * no `origin`, and their own scope is the one they act in, as before team sharing.
 *
 * ⚠ A PRODUCT BOUNDARY, NOT A SECURITY ONE: the same person may sign in on the web and see what is shared
 * to them there. The phone app shows no shared resources in its first version.
 */
export function reachesTeamShares(session: { user?: { id?: string | null } | null; apiKey?: unknown }): boolean {
  const userId = session.user?.id;
  return typeof userId === "string" && userId !== "" && !session.apiKey && apiKeyOfSession(session) === null && !signedInThroughApp(session);
}
