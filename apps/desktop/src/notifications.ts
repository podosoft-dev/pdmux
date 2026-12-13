/**
 * The desktop app's presenter for personal notices (docs/NOTIFICATIONS.md): the page decides
 * what to show and asks here; this turns the request into an OS notification, once per id
 * however many windows ask, and brings the app forward on a click.
 *
 * Electron-free so it can be tested: the notification factory, the support probe, the badge
 * setter and the click handler are injected by `main.ts`.
 */

export interface NotificationHandle {
  on(event: "click", listener: () => void): unknown;
  show(): void;
}

export type NotificationFactory = (options: { title: string; body: string }) => NotificationHandle;

export interface NotificationRequest {
  id: string;
  title: string;
  body: string;
  /** A same-origin path on the app (`/terminals`, `/workflows/runs/<id>`). */
  path: string;
}

export interface DesktopNotificationOptions {
  appUrl: () => string;
  factory: NotificationFactory;
  supported: () => boolean;
  /** A notification was clicked: show and focus the window, and tell the page which. */
  open: (request: { id: string; path: string }) => void;
  setBadge: (count: number) => boolean;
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

function capped(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  // Plain text: a notification shows no markup, and control characters have no place in it.
  return [...value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")].slice(0, max).join("");
}

/** The request when every field is what the page may send, else null. */
export function readRequest(value: unknown, appUrl: string): NotificationRequest | null {
  if (typeof value !== "object" || value === null) return null;
  const { id, title, body, path } = value as Record<string, unknown>;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) return null;
  const safeTitle = capped(title, TITLE_MAX);
  const safeBody = capped(body ?? "", BODY_MAX);
  const safePath = sameOriginPath(path, appUrl);
  if (!safeTitle || safeBody === null || !safePath) return null;
  return { id, title: safeTitle, body: safeBody, path: safePath };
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
    notification.on("click", () => this.options.open({ id: request.id, path: request.path }));
    this.shown.set(request.id, notification);
    while (this.shown.size > REMEMBERED_IDS) {
      const oldest = this.shown.keys().next().value;
      if (oldest === undefined) break;
      this.shown.delete(oldest);
    }
    notification.show();
    return "shown";
  }

  /** The app icon's count: what the rail's attention badge shows. */
  badge(value: unknown): boolean {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 9_999) return false;
    return this.options.setBadge(value);
  }
}
