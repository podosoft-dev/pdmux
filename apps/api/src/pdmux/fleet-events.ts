import type { AuthService } from "../auth/auth.service";
import type { Unsubscribe } from "@podosoft/podokit-runtime";
import { resolveScopeId } from "../fleet/session-scope";
import type { HostsService } from "../hosts/hosts.service";
import type { HostEvents } from "./host-events";
import type { Shutdown } from "../core/shutdown";

export interface FleetEventDependencies {
  auth: Pick<AuthService, "requireSession" | "guard">;
  hosts: Pick<HostsService, "listIds">;
  events: Pick<HostEvents, "subscribe" | "onInterruption">;
  /** The stream never finishes on its own, so it ends when the API starts shutting down. */
  shutdown: Pick<Shutdown, "onShutdown">;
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
  /** The latest notice per layout name, for this stream's own user only. */
  const layouts = new Map<string, LayoutNotice>();
  let layoutsOverflowed = false;
  let overflowed = false;
  let closed = false;
  let busy = false;
  let resync = false;
  let lastHeartbeat = Date.now();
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
    if (!("hostId" in event)) return;
    if (typeof event.type !== "string" || !event.type.startsWith("host.") || typeof event.hostId !== "string") return;
    const scopeId = "scopeId" in event && typeof event.scopeId === "string" ? event.scopeId : null;
    if (scopeId !== null) {
      if (pendingScopes.size < PENDING_LIMIT || pendingScopes.has(scopeId)) pendingScopes.add(scopeId);
      else overflowed = true;
    } else if (pending.size < PENDING_LIMIT || pending.has(event.hostId)) pending.add(event.hostId);
    else overflowed = true;
  });
  const stopResync = dependencies.events.onInterruption((): void => { resync = true; });
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    stopResync();
    stopShutdown();
    void Promise.resolve(unsubscribe()).catch(() => undefined);
    pending.clear();
    pendingScopes.clear();
    workflowScopes.clear();
    noticeScopes.clear();
    claimScopes.clear();
    noteScopes.clear();
    layouts.clear();
    request.signal.removeEventListener("abort", closeStream);
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller): void {
      closeStream = (): void => { cleanup(); controller.close(); };
      const send = (type: string, detail: Record<string, unknown> = {}): boolean => {
        // A slow reader gets the latest REST snapshot after reconnecting.
        if (closed || (controller.desiredSize ?? 0) <= 0) return false;
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type, ...detail })}\n\n`));
        return true;
      };
      const flush = async (): Promise<void> => {
        const quiet = pending.size === 0 && pendingScopes.size === 0 && workflowScopes.size === 0 && noticeScopes.size === 0
          && claimScopes.size === 0 && noteScopes.size === 0 && layouts.size === 0 && !overflowed && !layoutsOverflowed;
        if (closed || busy || (!resync && quiet && Date.now() - lastHeartbeat < 5_000)) return;
        busy = true;
        const changed = new Set(pending);
        const changedScopes = new Set(pendingScopes);
        const overflow = overflowed;
        const changedWorkflows = new Set(workflowScopes);
        const changedNotices = new Set(noticeScopes);
        const changedClaims = new Set(claimScopes);
        const changedNotes = new Set(noteScopes);
        const changedLayouts = [...layouts.values()];
        const layoutOverflow = layoutsOverflowed;
        layouts.clear();
        layoutsOverflowed = false;
        pending.clear();
        noticeScopes.clear();
        claimScopes.clear();
        noteScopes.clear();
        pendingScopes.clear();
        workflowScopes.clear();
        overflowed = false;
        try {
          // Membership and selected organization can change during a long connection.
          const fresh = new Request(request.url, { headers: request.headers });
          await dependencies.auth.guard(fresh);
          const session = await dependencies.auth.requireSession(fresh);
          if (resync) {
            // Kept until a full queue has room: it covers every change since.
            if (send("resync")) resync = false;
          } else {
            const scope = resolveScopeId(session);
            if (overflow || changedScopes.has(scope)) {
              send("hosts.changed");
            } else {
              const ids = changed.size > 0 ? await dependencies.hosts.listIds(scope) : [];
              if (closed) return;
              if (ids.some(id => changed.has(id))) send("hosts.changed");
            }
            if (changedWorkflows.has(scope)) send("workflows.changed");
            if (changedNotices.has(scope)) send("notifications.changed");
            if (changedClaims.has(scope)) send("claims.changed");
            if (changedNotes.has(scope)) send("notes.changed");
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
