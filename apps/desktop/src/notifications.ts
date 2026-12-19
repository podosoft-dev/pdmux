/**
 * The desktop app's presenter for personal notices (docs/NOTIFICATIONS.md): the page decides
 * what to show and asks here; this turns the request into an OS notification, once per id
 * however many windows ask, brings the app forward on a click, and closes it when the page says
 * that what it was about is over.
 *
 * Electron-free so it can be tested: the notification factory, the support probe, the badge
 * setter and the click handler are injected by `main.ts`.
 */

export interface NotificationHandle {
  on(event: "click", listener: () => void): unknown;
  show(): void;
  close(): void;
}

export type NotificationFactory = (options: { title: string; body: string }) => NotificationHandle;

export interface NotificationRequest {
  id: string;
  title: string;
  body: string;
  /** A same-origin path on the app (`/terminals`, `/workflows/runs/<id>`), or on the server when `server`. */
  path: string;
  /** `path` is a page of the connected server (a relayed approval), opened in the default browser. */
  server: boolean;
}

export interface DesktopNotificationOptions {
  appUrl: () => string;
  factory: NotificationFactory;
  supported: () => boolean;
  /** A notification was clicked: show and focus the window, and tell the page which. */
  open: (request: { id: string; path: string }) => void;
  setBadge: (count: number) => boolean;
  /** The origin of the server this app is signed in to, or null. */
  serverOrigin: () => string | null;
  /** Opens a URL in the default browser; given only `serverPageUrl`'s answer. */
  openExternal: (url: string) => void;
}

/** How many ids are remembered for deduplication (and notifications kept from collection). */
export const REMEMBERED_IDS = 200;
export const TITLE_MAX = 200;
export const BODY_MAX = 1_000;
const PATH_MAX = 512;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** `path` when it is a relative path on the app's own origin, else null. */
export function sameOriginPath(path: unknown, appUrl: string): string | null {
  if (typeof path !== "string" || path.length === 0 || path.length > PATH_MAX) return null;
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) return null;
  try {
    const base = new URL(appUrl);
    const target = new URL(path, base);
    if (target.origin !== base.origin) return null;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
}

/**
 * The server page a relayed notice names, as a URL on the connected server's own origin, else
 * null: no server, a server that is not http(s), or a path that leaves its origin.
 */
export function serverPageUrl(path: string, origin: string | null): string | null {
  if (!origin) return null;
  try {
    const base = new URL(origin);
    if ((base.protocol !== "https:" && base.protocol !== "http:") || base.origin !== origin) return null;
    const relative = sameOriginPath(path, origin);
    if (!relative) return null;
    const target = new URL(relative, base);
    return target.origin === base.origin ? target.href : null;
  } catch {
    return null;
  }
}

function capped(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  // Plain text: a notification shows no markup, and control characters have no place in it.
  return [...value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")].slice(0, max).join("");
}

/** The request when every field is what the page may send, else null. */
export function readRequest(value: unknown, appUrl: string): NotificationRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, title, body, path, server } = value as Record<string, unknown>;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) return null;
  const safeTitle = capped(title, TITLE_MAX);
  const safeBody = capped(body ?? "", BODY_MAX);
  // A server page is checked against the server's origin on the click, when it is known.
  const safePath = sameOriginPath(path, appUrl);
  if (!safeTitle || safeBody === null || !safePath) return null;
  return { id, title: safeTitle, body: safeBody, path: safePath, server: server === true };
}

export class DesktopNotifications {
  /** Ids already shown, oldest first, with the notification held so a click still reaches us. */
  private readonly shown = new Map<string, NotificationHandle>();

  constructor(private readonly options: DesktopNotificationOptions) {}

  status(): { supported: boolean } {
    return { supported: this.options.supported() };
  }

  /** `shown`: a new notification; `duplicate`: this id was shown already (another window asked). */
  show(value: unknown): "shown" | "duplicate" | "unsupported" | "invalid" {
    const request = readRequest(value, this.options.appUrl());
    if (!request) return "invalid";
    if (this.shown.has(request.id)) return "duplicate";
    if (!this.options.supported()) return "unsupported";
    const notification = this.options.factory({ title: request.title, body: request.body });
    notification.on("click", () => this.click(request));
    this.shown.set(request.id, notification);
    while (this.shown.size > REMEMBERED_IDS) {
      const oldest = this.shown.keys().next().value;
      if (oldest === undefined) break;
      this.shown.delete(oldest);
    }
    notification.show();
    return "shown";
  }

  /**
   * Closes the notification of `id`; false when this app put none up. The id stays remembered, so a window that
   * asks late does not put it up again. One from before a restart of the app has no handle and stays.
   */
  close(value: unknown): boolean {
    const notification = typeof value === "string" ? this.shown.get(value) : undefined;
    notification?.close();
    return notification !== undefined;
  }

  /**
   * A session's notice opens inside the app. A server page opens in the default browser, and
   * only on the connected server's origin; with no server (signed out since) nothing opens.
   */
  private click(request: NotificationRequest): void {
    if (!request.server) {
      this.options.open({ id: request.id, path: request.path });
      return;
    }
    const url = serverPageUrl(request.path, this.options.serverOrigin());
    if (url) this.options.openExternal(url);
  }

  /** The app icon's count: what the rail's attention badge shows. */
  badge(value: unknown): boolean {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 9_999) return false;
    return this.options.setBadge(value);
  }
}
