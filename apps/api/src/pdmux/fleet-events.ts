import type { AuthService } from "../auth/auth.service";
import type { Unsubscribe } from "@podosoft/podokit-runtime";
import { In, type DataSource } from "typeorm";
import type { Memberships } from "../auth/memberships";
import type { AccessService } from "../fleet/access";
import { dropLostOrganization, type MemberCheck } from "../fleet/member-scope";
import { ResourceShare } from "../fleet/resource-share.entity";
import { resolveScopeId, type ScopedSession } from "../fleet/session-scope";
import { reachesTeamShares } from "../auth/session-client";
import type { HostsService } from "../hosts/hosts.service";
import { accessWatch } from "../terminal/access-watch";
import { refusesAccess } from "../terminal/terminal-access";
import type { HostEvents } from "./host-events";
import type { Shutdown } from "../core/shutdown";

export interface FleetEventDependencies {
  auth: Pick<AuthService, "requireSession" | "guard">;
  hosts: Pick<HostsService, "listIds">;
  events: Pick<HostEvents, "subscribe" | "onInterruption">;
  /** The stream never finishes on its own, so it ends when the API starts shutting down. */
  shutdown: Pick<Shutdown, "onShutdown">;
  /** Absent in the desktop app, which has no organizations. */
  isMember?: MemberCheck;
  /** The hosts shared to the person through teams. Absent where there are no teams (the desktop app). */
  team?: FleetTeamReach;
  /** Who reads a chat of a shared host. Absent where there are no teams. */
  chats?: ChatReach;
}

/**
 * Chats are read by `operate`, not by every share: a host shared to view shows none, and one session shared to operate
 * shows its own. So a chat notice of somebody else's scope asks this, and not the hosts' reach above.
 */
export interface ChatReach {
  /** The hosts the person has any share of, whole or one session. */
  hosts(session: ScopedSession): Promise<string[]>;
  /** Whether the person reads a chat of this host in that scope, read now. */
  reads(session: ScopedSession, scopeId: string, hostId: string): Promise<boolean>;
}

/**
 * The hosts a person's stream hears about through team shares (`fleet/access.ts`), besides their own.
 *
 * Only a share of a whole host counts. A share of one native session opens nothing of its host: no
 * host change, no metrics, nothing of its other sessions reaches the stream through it.
 */
export interface FleetTeamReach {
  /** The hosts shared whole to this person now. */
  hosts(session: ScopedSession): Promise<string[]>;
  /** Whether this host still is, read now. */
  holds(session: ScopedSession, hostId: string): Promise<boolean>;
  /**
   * The person's personal scope while it is theirs besides the scope they act in (team sharing on, an
   * organization active, a person and not a key), else null: `GET /hosts` lists its hosts then too.
   */
  personal(session: ScopedSession): Promise<string | null>;
}

/** Shared hosts asked about per person and check; past it, the rest are not heard about. */
const SHARED_HOST_LIMIT = 256;

/** The stream's team reach over the one access decision: a host counts while `view` of it holds through a team. */
export function fleetTeamReach(access: Pick<AccessService, "host" | "ownScope" | "sharingOn">, candidates: (userId: string) => Promise<string[]>): FleetTeamReach {
  const holds = async (session: ScopedSession, hostId: string): Promise<boolean> => {
    try {
      return (await access.host(session, hostId, "view")).via === "team";
    } catch (error) {
      if (refusesAccess(error)) return false;
      throw error;
    }
  };
  return {
    holds,
    hosts: async (session) => {
      const userId = session.user?.id;
      // A key or the phone app never reaches a share; the decision says so too, this only saves the reads.
      if (typeof userId !== "string" || !reachesTeamShares(session)) return [];
      // With the switch off no host is reached through a team: the check every few seconds reads no share or team.
      if (!(await access.sharingOn())) return [];
      const ids = (await candidates(userId)).slice(0, SHARED_HOST_LIMIT);
      const held = await Promise.all(ids.map(async (id) => ((await holds(session, id)) ? id : null)));
      return held.filter((id): id is string => id !== null);
    },
    personal: async (session) => {
      const userId = session.user?.id;
      if (typeof userId !== "string" || userId === "") return null;
      const scope = `personal:${userId}`;
      if (scope === resolveScopeId(session)) return null;
      return (await access.ownScope(session, scope)) ? scope : null;
    },
  };
}

/** The hosts shared whole to a team this person is in, whoever shared them. Which still hold is `fleetTeamReach`'s. */
export function sharedHostCandidates(dataSource: DataSource, memberships: Pick<Memberships, "teams">): (userId: string) => Promise<string[]> {
  return async (userId) => {
    const teams = [...new Set((await memberships.teams(userId)).map((team) => team.teamId))];
    if (teams.length === 0) return [];
    const rows = await dataSource.getRepository(ResourceShare).find({
      where: { resourceType: "host", teamId: In(teams) },
      select: { id: true, hostId: true },
      take: SHARED_HOST_LIMIT,
    });
    return [...new Set(rows.flatMap((row) => (typeof row.hostId === "string" ? [row.hostId] : [])))];
  };
}

function sameMembers(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((id) => right.has(id));
}

interface LayoutNotice { name: string; revision: number; writer: string | null; deleted?: true }

/** The part of a `layout.changed` bus event a browser may see, or null when it is not `owner`'s. */
function layoutNotice(event: object, owner: string): LayoutNotice | null {
  const value = event as Record<string, unknown>;
  if (value.userId !== owner || typeof value.name !== "string" || typeof value.revision !== "number") return null;
  return {
    name: value.name,
    revision: value.revision,
    writer: typeof value.writer === "string" ? value.writer : null,
    ...(value.deleted === true ? { deleted: true as const } : {}),
  };
}

/** Distinct ids and scopes one flush remembers; past it every listener is told to re-read. */
const PENDING_LIMIT = 256;

/**
 * Send bounded invalidations; host payloads still use the authorized REST view.
 * `resync` replaces `hosts.changed` after the event bus was interrupted: notices
 * published meanwhile never arrived, so the client reloads everything it shows.
 *
 * A notice that names its `scopeId` is matched by scope instead of by the hosts
 * the scope lists now: a host that was deleted or moved away is no longer listed,
 * and matching by id alone dropped exactly the notices that should remove it.
 * When more notices arrive in one flush than it remembers, the stream says
 * `hosts.changed` instead of guessing which ones were someone else's.
 *
 * Hosts shared to the person through a team (`team`) are heard about too, and only while the share holds:
 * a notice of one is checked again when it is sent, and every `ACCESS_RECHECK_MS` the stream asks again
 * which hosts it reaches, without waiting for a notice or a membership event (best effort, and the bus may
 * be down). A host that stopped being shared gets one `hosts.changed`, so the screen drops it, and nothing
 * after. The same check closes the stream once its login is gone (signed out, banned).
 */
export async function fleetEventResponse(request: Request, dependencies: FleetEventDependencies): Promise<Response> {
  await dependencies.auth.guard(request);
  const owner = (await dependencies.auth.requireSession(request)).user.id;
  const encoder = new TextEncoder();
  const pending = new Set<string>();
  const pendingScopes = new Set<string>();
  const workflowScopes = new Set<string>();
  const noticeScopes = new Set<string>();
  const claimScopes = new Set<string>();
  const noteScopes = new Set<string>();
  /** The hosts on which a credential's state changed: said besides `hosts.changed`, which every heartbeat is too. */
  const credentialHosts = new Set<string>();
  let credentialsOverflowed = false;
  /** The latest notice per layout name, for this stream's own user only. */
  const layouts = new Map<string, LayoutNotice>();
  let layoutsOverflowed = false;
  /** Chats that changed, by scope and host: told to the scope, or to whom the host is shared. */
  const conversationPending = new Map<string, { scopeId: string; hostId: string }>();
  let conversationsOverflowed = false;
  /** The shared hosts, by scope and host, of which the person read a chat at the last notice: the end of the last one is told too. */
  const chatsRead = new Set<string>();
  let seenPending = false;
  let overflowed = false;
  let closed = false;
  let busy = false;
  let resync = false;
  let lastHeartbeat = Date.now();
  /** The hosts shared whole to this person at the last check; null before the first. */
  let reached: ReadonlySet<string> | null = null;
  /** The personal scope heard besides the active one at the last check (`FleetTeamReach.personal`); undefined before the first. */
  let personalReached: string | null | undefined;
  /** Notices of shared hosts since the last flush, each checked again before it is told. */
  const sharedPending = new Set<string>();
  let reachChanged = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closeStream = (): void => {};
  let stopShutdown = (): void => {};
  const unsubscribe: Unsubscribe = await dependencies.events.subscribe((event: unknown): void => {
    if (typeof event !== "object" || event === null || !("type" in event)) return;
    if (event.type === "layout.changed") {
      // A layout belongs to one person: no other user's stream hears that it changed.
      const notice = layoutNotice(event, owner);
      if (!notice) return;
      if (layouts.size < PENDING_LIMIT || layouts.has(notice.name)) layouts.set(notice.name, notice);
      else layoutsOverflowed = true;
      return;
    }
    if (event.type === "workflows.changed") {
      // Scoped like a removed host: only the organization whose workflows changed hears it.
      const scopeId = "scopeId" in event && typeof event.scopeId === "string" ? event.scopeId : null;
      if (scopeId !== null && (workflowScopes.size < PENDING_LIMIT || workflowScopes.has(scopeId))) workflowScopes.add(scopeId);
      return;
    }
    if (event.type === "notifications.changed") {
      // Scoped the same way: only the organization whose feed grew hears it, and nothing of the item.
      const scopeId = "scopeId" in event && typeof event.scopeId === "string" ? event.scopeId : null;
      if (scopeId !== null && (noticeScopes.size < PENDING_LIMIT || noticeScopes.has(scopeId))) noticeScopes.add(scopeId);
      return;
    }
    if (event.type === "claims.changed") {
      // Scoped the same way: only the organization whose claims changed hears it, and nothing of a claim.
      const scopeId = "scopeId" in event && typeof event.scopeId === "string" ? event.scopeId : null;
      if (scopeId !== null && (claimScopes.size < PENDING_LIMIT || claimScopes.has(scopeId))) claimScopes.add(scopeId);
      return;
    }
    if (event.type === "notes.changed") {
      // Scoped the same way, and never a word of a note: the screen re-reads the counts.
      const scopeId = "scopeId" in event && typeof event.scopeId === "string" ? event.scopeId : null;
      if (scopeId !== null && (noteScopes.size < PENDING_LIMIT || noteScopes.has(scopeId))) noteScopes.add(scopeId);
      return;
    }
    if (event.type === "chat.seen") {
      // What one person has seen is nobody else's business.
      if ("userId" in event && event.userId === owner) seenPending = true;
      return;
    }
    if (event.type === "conversations.changed") {
      if (!("scopeId" in event) || !("hostId" in event) || typeof event.scopeId !== "string" || typeof event.hostId !== "string") return;
      const key = `${event.scopeId} ${event.hostId}`;
      if (conversationPending.size < PENDING_LIMIT || conversationPending.has(key)) conversationPending.set(key, { scopeId: event.scopeId, hostId: event.hostId });
      else conversationsOverflowed = true;
      return;
    }
    if (!("hostId" in event)) return;
    if (typeof event.type !== "string" || !event.type.startsWith("host.") || typeof event.hostId !== "string") return;
    if (event.type === "host.credentials-changed") {
      if (credentialHosts.size < PENDING_LIMIT) credentialHosts.add(event.hostId);
      else credentialsOverflowed ||= !credentialHosts.has(event.hostId);
    }
    // Scoped or not: a shared host is listed in its owner's scope, never in this person's.
    if (reached?.has(event.hostId)) sharedPending.add(event.hostId);
    const scopeId = "scopeId" in event && typeof event.scopeId === "string" ? event.scopeId : null;
    if (scopeId !== null) {
      if (pendingScopes.size < PENDING_LIMIT || pendingScopes.has(scopeId)) pendingScopes.add(scopeId);
      else overflowed = true;
    } else if (pending.size < PENDING_LIMIT || pending.has(event.hostId)) pending.add(event.hostId);
    else overflowed = true;
  });
  const stopResync = dependencies.events.onInterruption((): void => { resync = true; });
  const team = dependencies.team;
  const watch = accessWatch(async (): Promise<void> => {
    if (closed) return;
    try {
      const fresh = new Request(request.url, { headers: request.headers });
      await dependencies.auth.guard(fresh);
      const session = await dependencies.auth.requireSession(fresh);
      await dropLostOrganization(session, dependencies.isMember);
      if (!team) return;
      // A failed read reaches nothing until the next check: it opens nothing.
      const now = new Set(await team.hosts(session).catch((): string[] => []));
      const personalNow = await team.personal(session).catch((): null => null);
      if (closed) return;
      if (reached !== null && !sameMembers(reached, now)) reachChanged = true;
      // The personal hosts came into the list or left it (the switch, the active organization): the screen reads it again.
      if (personalReached !== undefined && personalReached !== personalNow) reachChanged = true;
      reached = now;
      personalReached = personalNow;
    } catch {
      if (!closed) closeStream();
    }
  });
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    watch.stop();
    clearInterval(timer);
    stopResync();
    stopShutdown();
    void Promise.resolve(unsubscribe()).catch(() => undefined);
    pending.clear();
    pendingScopes.clear();
    sharedPending.clear();
    workflowScopes.clear();
    noticeScopes.clear();
    claimScopes.clear();
    noteScopes.clear();
    credentialHosts.clear();
    layouts.clear();
    conversationPending.clear();
    chatsRead.clear();
    request.signal.removeEventListener("abort", closeStream);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      closeStream = (): void => { cleanup(); controller.close(); };
      const send = (type: string, detail: Record<string, unknown> = {}): boolean => {
        if (closed) return false;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type, ...detail })}\n\n`));
        return true;
      };
      const flush = async (): Promise<void> => {
        const quiet = pending.size === 0 && pendingScopes.size === 0 && workflowScopes.size === 0 && noticeScopes.size === 0
          && claimScopes.size === 0 && noteScopes.size === 0 && layouts.size === 0 && !overflowed && !layoutsOverflowed
          && conversationPending.size === 0 && !conversationsOverflowed && !seenPending
          && sharedPending.size === 0 && !reachChanged;
        // ⚠ A READER THAT IS BEHIND WAITS, IT LOSES NOTHING: what came stays gathered until the last notices are taken, and
        // then all of it goes. The queue holds one chunk, so asking before each notice dropped every one after the first.
        if (closed || busy || (controller.desiredSize ?? 0) <= 0) return;
        if (!resync && quiet && Date.now() - lastHeartbeat < 5_000) return;
        busy = true;
        const changed = new Set(pending);
        const changedScopes = new Set(pendingScopes);
        const overflow = overflowed;
        const changedWorkflows = new Set(workflowScopes);
        const changedNotices = new Set(noticeScopes);
        const changedClaims = new Set(claimScopes);
        const changedNotes = new Set(noteScopes);
        const changedCredentials = new Set(credentialHosts);
        const credentialsOverflow = credentialsOverflowed;
        const changedLayouts = [...layouts.values()];
        const layoutOverflow = layoutsOverflowed;
        const changedShared = [...sharedPending];
        const reachMoved = reachChanged;
        const changedChats = [...conversationPending.values()];
        const chatsOverflow = conversationsOverflowed;
        const seenMoved = seenPending;
        conversationPending.clear();
        conversationsOverflowed = false;
        seenPending = false;
        sharedPending.clear();
        reachChanged = false;
        layouts.clear();
        layoutsOverflowed = false;
        pending.clear();
        noticeScopes.clear();
        claimScopes.clear();
        noteScopes.clear();
        credentialHosts.clear();
        credentialsOverflowed = false;
        pendingScopes.clear();
        workflowScopes.clear();
        overflowed = false;
        try {
          // Membership and selected organization can change during a long connection.
          const fresh = new Request(request.url, { headers: request.headers });
          await dependencies.auth.guard(fresh);
          const session = await dependencies.auth.requireSession(fresh);
          await dropLostOrganization(session, dependencies.isMember);
          if (resync) {
            // It covers every change since.
            if (send("resync")) resync = false;
          } else {
            const scope = resolveScopeId(session);
            // Read now, like a share below: the switch turned off since the last check is not told about.
            const personal = team ? await team.personal(session).catch((): null => null) : null;
            if (closed) return;
            const mine = personal === null ? [scope] : [scope, personal];
            let hostsChanged = overflow || mine.some((own) => changedScopes.has(own)) || reachMoved;
            for (const own of mine) {
              if (hostsChanged || changed.size === 0) break;
              const ids = await dependencies.hosts.listIds(own);
              if (closed) return;
              hostsChanged = ids.some(id => changed.has(id));
            }
            // Read again now: a share taken back since the last check is not told about.
            for (const hostId of changedShared) {
              if (hostsChanged || !team) break;
              hostsChanged = await team.holds(session, hostId).catch(() => false);
              if (closed) return;
            }
            if (hostsChanged) send("hosts.changed");
            if (mine.some((own) => changedWorkflows.has(own))) send("workflows.changed");
            if (changedNotices.has(scope)) send("notifications.changed");
            if (changedClaims.has(scope)) send("claims.changed");
            if (changedNotes.has(scope)) send("notes.changed");
            const othersChats = changedChats.filter((chat) => !mine.includes(chat.scopeId));
            let chatsChanged = chatsOverflow || othersChats.length < changedChats.length;
            // Chats of shared hosts: asked now, and each of them although the notice goes out anyway, since the next one
            // goes by what is remembered here. Somebody who read a chat and reads none any more hears it once; somebody who
            // never did hears nothing. A check that failed changes nothing of what is remembered.
            if (othersChats.length > 0 && dependencies.chats) {
              const shared = await dependencies.chats.hosts(session).then((ids) => new Set(ids), () => null);
              for (const { scopeId, hostId } of othersChats) {
                const key = `${scopeId} ${hostId}`;
                const before = chatsRead.has(key);
                let reads = shared ? shared.has(hostId) : before;
                if (shared && reads) reads = await dependencies.chats.reads(session, scopeId, hostId).catch(() => before);
                if (closed) return;
                if (reads) chatsRead.add(key);
                else chatsRead.delete(key);
                chatsChanged ||= reads || before;
              }
            }
            if (chatsChanged) send("conversations.changed");
            if (seenMoved) send("chat.seen");
            // Only of the scope's own hosts: a person whom a host is shared with has no credentials of it to read.
            if (credentialsOverflow || (changedCredentials.size > 0 && (await dependencies.hosts.listIds(scope)).some((id) => changedCredentials.has(id)))) send("credentials.changed");
            // Without a name the screen reads every layout again.
            if (layoutOverflow) send("layout.changed");
            else for (const notice of changedLayouts) send("layout.changed", { ...notice });
          }
          if (Date.now() - lastHeartbeat >= 5_000) {
            send("heartbeat");
            lastHeartbeat = Date.now();
          }
        } catch {
          if (!closed) closeStream();
        } finally { busy = false; }
      };
      send("ready");
      timer = setInterval(() => { void flush(); }, 250);
      watch.start();
      // The shared hosts are read at once; the login was just checked.
      if (team) void watch.now();
      request.signal.addEventListener("abort", closeStream, { once: true });
      stopShutdown = dependencies.shutdown.onShutdown(closeStream);
      if (request.signal.aborted) closeStream();
    },
    cancel(): void { cleanup(); },
  });
  return new Response(stream, { headers: {
    "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no",
  } });
}
