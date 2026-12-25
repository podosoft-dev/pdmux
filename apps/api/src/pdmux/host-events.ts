import type { EventBus, Unsubscribe } from "@podosoft/podokit-runtime";
import { ProductLogger } from "../logging/product-logger";

/**
 * Bus topic for host change notices. It is not an SSE topic: `/fleet/events`
 * subscribes to it and re-checks the session and scope before telling a browser
 * that its hosts changed, so these notices never reach a client as they are.
 */
export const HOST_EVENTS_TOPIC = "pdmux.hosts";

export interface HostEvent {
  type: `host.${string}`;
  hostId: string;
  /**
   * The scope whose host list changed. Set it when the host may no longer be
   * listed in that scope (removed, moved away): `/fleet/events` then matches the
   * scope instead of looking the id up in a list it has already left.
   */
  scopeId?: string;
}

/**
 * An organization's workflows or runs changed. It rides the same topic and the same
 * stream: `/fleet/events` sends `workflows.changed` to that scope only, and the screen
 * re-reads the REST view, so no run detail travels on the bus.
 */
export interface WorkflowsChangedEvent {
  type: "workflows.changed";
  scopeId: string;
}

/**
 * An organization's personal notice feed has a new item. Like `workflows.changed` it carries
 * no detail: `/fleet/events` sends `notifications.changed` to that scope only, and a client
 * reads `GET /notifications` after its cursor.
 */
export interface NotificationsChangedEvent {
  type: "notifications.changed";
  scopeId: string;
}

/**
 * An organization's work claims changed (set, released, ended or expired). Like
 * `workflows.changed` it carries no detail: `/fleet/events` sends `claims.changed` to that
 * scope only, and the screen re-reads `GET /claims`.
 */
export interface ClaimsChangedEvent {
  type: "claims.changed";
  scopeId: string;
}

/**
 * An organization's session notes changed (left, read, gone, or a session's notes turned off
 * or on). No detail, never a word of a note: the screen re-reads `GET /notes`.
 */
export interface NotesChangedEvent {
  type: "notes.changed";
  scopeId: string;
}

/**
 * One of a user's saved layouts changed. Same topic, same stream: `/fleet/events` passes it
 * to that user's own streams only, and the screen re-reads the layout over REST.
 */
export interface LayoutChangedEvent {
  type: "layout.changed";
  userId: string;
  name: string;
  revision: number;
  writer: string | null;
  deleted?: boolean;
}

/**
 * A chat of the organization connected, disconnected, got a message, lost some, or its question changed. `/fleet/events`
 * says `conversations.changed` alone to the scope and to people the host is shared with: no text, no session.
 */
export interface ConversationsChangedEvent {
  type: "conversations.changed";
  scopeId: string;
  hostId: string;
}

/** What a person has seen moved; only that person's own streams hear `chat.seen`. */
export interface ChatSeenEvent {
  type: "chat.seen";
  userId: string;
}

export type HostEventListener = (event: unknown) => void;

/** Fans host change notices out to every API replica through the events provider. */
export class HostEvents {
  private readonly logger = new ProductLogger(HostEvents.name);

  constructor(private readonly bus: EventBus) {}

  /** Best-effort: the state behind the notice is already committed. */
  publish(event: HostEvent): void {
    void this.bus.publish(HOST_EVENTS_TOPIC, event).catch((error: unknown) => {
      this.logger.warn(`Publish host event failed type=${event.type}: ${String(error)}`);
    });
  }

  /** Best-effort, like `publish`: a screen that misses it re-reads on its next open. */
  publishWorkflowsChanged(scopeId: string): void {
    const event: WorkflowsChangedEvent = { type: "workflows.changed", scopeId };
    void this.bus.publish(HOST_EVENTS_TOPIC, event).catch((error: unknown) => {
      this.logger.warn(`Publish workflow event failed scope=${scopeId}: ${String(error)}`);
    });
  }

  /** Best-effort, like `publish`: a screen that misses it re-reads on its next reconnect. */
  publishClaimsChanged(scopeId: string): void {
    const event: ClaimsChangedEvent = { type: "claims.changed", scopeId };
    void this.bus.publish(HOST_EVENTS_TOPIC, event).catch((error: unknown) => {
      this.logger.warn(`Publish claim event failed scope=${scopeId}: ${String(error)}`);
    });
  }

  /** Best-effort, like `publish`: a screen that misses it re-reads on its next reconnect. */
  publishNotesChanged(scopeId: string): void {
    const event: NotesChangedEvent = { type: "notes.changed", scopeId };
    void this.bus.publish(HOST_EVENTS_TOPIC, event).catch((error: unknown) => {
      this.logger.warn(`Publish note event failed scope=${scopeId}: ${String(error)}`);
    });
  }

  /** Best-effort, like `publish`: a client that misses it reads the feed on its next notice or reconnect. */
  publishNotificationsChanged(scopeId: string): void {
    const event: NotificationsChangedEvent = { type: "notifications.changed", scopeId };
    void this.bus.publish(HOST_EVENTS_TOPIC, event).catch((error: unknown) => {
      this.logger.warn(`Publish notification event failed scope=${scopeId}: ${String(error)}`);
    });
  }

  /** Best-effort, like `publish`: a screen that misses it re-reads on its next reconnect. */
  publishLayoutChanged(change: Omit<LayoutChangedEvent, "type">): void {
    const event: LayoutChangedEvent = { type: "layout.changed", ...change };
    void this.bus.publish(HOST_EVENTS_TOPIC, event).catch((error: unknown) => {
      this.logger.warn(`Publish layout event failed name=${change.name}: ${String(error)}`);
    });
  }

  /** Best-effort, like `publish`: a screen that misses it re-reads on its next slow check. */
  publishConversationsChanged(scopeId: string, hostId: string): void {
    const event: ConversationsChangedEvent = { type: "conversations.changed", scopeId, hostId };
    void this.bus.publish(HOST_EVENTS_TOPIC, event).catch((error: unknown) => {
      this.logger.warn(`Publish conversation event failed scope=${scopeId}: ${String(error)}`);
    });
  }

  /** Best-effort, like `publish`. */
  publishChatSeen(userId: string): void {
    const event: ChatSeenEvent = { type: "chat.seen", userId };
    void this.bus.publish(HOST_EVENTS_TOPIC, event).catch((error: unknown) => {
      this.logger.warn(`Publish chat seen event failed: ${String(error)}`);
    });
  }

  subscribe(listener: HostEventListener): Promise<Unsubscribe> {
    return this.bus.subscribe(HOST_EVENTS_TOPIC, listener);
  }

  /**
   * Calls `listener` when the bus delivers again after an interruption, during
   * which notices may have been lost. An in-process bus loses none and never calls it.
   */
  onInterruption(listener: () => void): Unsubscribe {
    return this.bus.onInterruption?.(listener) ?? ((): void => {});
  }
}
