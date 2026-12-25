import { AsyncLocalStorage } from "node:async_hooks";
import type { User } from "better-auth";
import { AppException } from "@podosoft/podokit-contracts";
import { CLIENT_ADDRESS_HEADER } from "../core/client-address";
import { apiKeySessionRecord, type ApiKeyIdentity } from "./api-key-policy";

/**
 * Lets this server call ONE Better Auth function as the person whose API key asked, without giving the key a session.
 *
 * Better Auth finds who is asking by itself, from a cookie. A key has none, and gets none: during the one call below, and
 * for the one path it names, a before-hook (`key-boundary.ts`) puts the person where Better Auth looks first. Better Auth
 * then judges their role, runs its hooks and writes its audit row as for a request of theirs.
 *
 * ⚠ THE CALLER HAS CHECKED THE KEY'S EXTRA PERMISSION AND ORGANIZATION. Better Auth knows of neither.
 */

/** ⚠ A CLOSED LIST. A path joins it in the change that opens what it does to keys. */
const ACTING_PATHS = ["/organization/create-team"] as const;
export type ActingPath = (typeof ACTING_PATHS)[number];

/** How long the record says it lasts. Nothing stores it; it is gone when the call ends. */
const ACTING_MS = 60_000;

export interface ActingPerson {
  user: User;
  key: ApiKeyIdentity;
  /** For the audit row, as the API resolved it. */
  clientAddress: string | null;
}

interface Acting {
  path: ActingPath;
  session: { user: User; session: Record<string, unknown> };
  /** Given out once: what Better Auth or a hook of ours calls from inside the call is not the person's. */
  used: boolean;
  /** False once the call ended: work it left behind still sees this object. */
  live: boolean;
}

const acting = new AsyncLocalStorage<Acting>();

interface HookContext {
  path?: string;
  request?: Request;
}

function forCall(ctx: HookContext): Acting | null {
  const now = acting.getStore();
  // ⚠ NEVER FOR AN HTTP REQUEST: that one says itself who is asking.
  return now && now.live && !now.used && !ctx.request && ctx.path === now.path ? now : null;
}

export function actsForPerson(ctx: HookContext): boolean {
  return forCall(ctx) !== null;
}

/** The person this call is for, once; null for any other call. */
export function takeActingSession(ctx: HookContext): Acting["session"] | null {
  const now = forCall(ctx);
  if (!now) return null;
  now.used = true;
  return now.session;
}

/**
 * Runs `call`, which calls the Better Auth function of `path` with the headers it is given.
 *
 * ⚠ THE HEADERS MUST BE PASSED ON. Better Auth takes a call with neither a session nor headers for the server's own and
 * checks nothing; with headers and no session it answers 401. They carry no key and no cookie.
 */
export async function actAsPerson<T>(path: ActingPath, person: ActingPerson, call: (headers: Headers) => Promise<T>): Promise<T> {
  const { user, key, clientAddress } = person;
  if (!ACTING_PATHS.includes(path)) throw new Error(`Nothing may be done for a person at ${path}`);
  if (!user?.id || user.id !== key.userId) throw new AppException("UNAUTHORIZED", "The person of this API key was not found.", 401);
  const store: Acting = {
    path,
    session: { user, session: apiKeySessionRecord(key, new Date(Date.now() + ACTING_MS)) },
    used: false,
    live: true,
  };
  try {
    return await acting.run(store, () => call(new Headers(clientAddress ? { [CLIENT_ADDRESS_HEADER]: clientAddress } : {})));
  } finally {
    store.live = false;
  }
}
