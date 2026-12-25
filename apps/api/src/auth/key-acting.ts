import { AsyncLocalStorage } from "node:async_hooks";
import type { User } from "better-auth";
import { AppException } from "@podosoft/podokit-contracts";
import { CLIENT_ADDRESS_HEADER } from "../core/client-address";
import { ProductLogger } from "../logging/product-logger";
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

const logger = new ProductLogger("KeyActing");

/** ⚠ A CLOSED LIST. A path joins it in the change that opens what it does to keys. */
const ACTING_PATHS = ["/organization/create-team", "/organization/invite-member"] as const;
export type ActingPath = (typeof ACTING_PATHS)[number];

/** How long the record says it lasts. Nothing stores it; it is gone when the call ends. */
const ACTING_MS = 60_000;

export interface ActingPerson {
  user: User;
  key: ApiKeyIdentity;
  /** For the audit row, as the API resolved it. */
  clientAddress: string | null;
}

/**
 * The one invitation a call of `/organization/invite-member` may make: this address, into this organization, as a member.
 *
 * ⚠ ITS ID IS THE LINK: whoever has it and the address can accept. The caller chooses it, so that it is on record before
 * there is anything to accept, and it is taken out of what the call answers, before the audit hook reads that.
 */
export interface ActingInvitation {
  readonly id: string;
  readonly email: string;
  readonly organizationId: string;
  /** The id Better Auth stored; the caller compares. */
  stored?: string;
  /** Whether the mail server took the message. Better Auth itself only logs a failure. */
  mail?: Promise<boolean>;
}

const INVITE: ActingPath = "/organization/invite-member";

interface Acting {
  invitation: ActingInvitation | null;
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
  context?: { session?: unknown };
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

/** What of Better Auth's own context, a copy for each call, decides an invitation's id and waits for its mail. */
interface CallContext {
  generateId: (options: { model: string; size?: number }) => string | false;
  runInBackgroundOrAwait: (work: Promise<unknown> | void) => unknown;
}

/**
 * Holds a call of `/organization/invite-member` to the invitation it was started for, gives that its id, and keeps what
 * becomes of its mail. Any other call is left as it is.
 *
 * ⚠ THE WHOLE BODY IS COMPARED: `role` and `teamId` widen an invitation, and `resend` prolongs one a person made.
 */
export function steerInvitation(ctx: { path?: string; body?: unknown; context: CallContext }): void {
  if (ctx.path !== INVITE) return;
  const invitation = acting.getStore()?.invitation;
  const { email, organizationId, role, ...more } = (ctx.body ?? {}) as Record<string, unknown>;
  if (!invitation || email !== invitation.email || organizationId !== invitation.organizationId || role !== "member" || Object.keys(more).length > 0) {
    throw new Error("This is not the invitation the call was started for");
  }
  const { generateId } = ctx.context;
  ctx.context.generateId = (options) => (options.model === "invitation" ? invitation.id : generateId(options));
  // Not waited for here: the caller holds a lock, and a mail server may take minutes.
  ctx.context.runInBackgroundOrAwait = (work) => {
    invitation.mail = Promise.resolve(work).then(() => true, (error: unknown) => {
      // ⚠ NOT ITS MESSAGE: a mail server may quote the mail it refused, and the link is in it.
      const { code, responseCode } = (error ?? {}) as { code?: unknown; responseCode?: unknown };
      logger.error(`The mail of an invitation was not taken (${String(code ?? "no code")}, ${String(responseCode ?? "no answer")})`);
      return false;
    });
  };
}

/** The invitation of this very call, for its after-hook; null for any other call. */
export function madeInvitation(ctx: HookContext): ActingInvitation | null {
  const now = acting.getStore();
  // The session is this call's own object, which only `takeActingSession` gives out.
  return now && ctx.context?.session === now.session ? now.invitation : null;
}

/**
 * Runs `call`, which calls the Better Auth function of `path` with the headers it is given.
 *
 * ⚠ THE HEADERS MUST BE PASSED ON. Better Auth takes a call with neither a session nor headers for the server's own and
 * checks nothing; with headers and no session it answers 401. They carry no key and no cookie.
 */
export async function actAsPerson<T>(path: ActingPath, person: ActingPerson, call: (headers: Headers) => Promise<T>, invitation: ActingInvitation | null = null): Promise<T> {
  const { user, key, clientAddress } = person;
  if (!ACTING_PATHS.includes(path)) throw new Error(`Nothing may be done for a person at ${path}`);
  if (!user?.id || user.id !== key.userId) throw new AppException("UNAUTHORIZED", "The person of this API key was not found.", 401);
  const store: Acting = {
    path,
    invitation,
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
