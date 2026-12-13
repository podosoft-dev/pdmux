/**
 * Where a notice is shown on this platform: the desktop app's OS notification through its
 * preload bridge, else the browser's Web Notifications API. One module so the presenter and
 * the settings tab's test button show a notice the same way.
 */

/** The preload bridge `apps/desktop/src/preload.cts` exposes as `pdmuxDesktop.notifications`. */
export interface DesktopNoticeBridge {
  show(notice: ShownNotice): Promise<unknown>;
  status(): Promise<unknown>;
  badge(count: number): Promise<unknown>;
  onOpen(listener: (target: { id: string; path: string }) => void): () => void;
}

export interface ShownNotice {
  id: string;
  title: string;
  body: string;
  path: string;
  /** The desktop app only: `path` is a page of the connected server, opened in the browser. */
  server?: boolean;
}

export type BrowserPermission = "unsupported" | "default" | "granted" | "denied";

export function desktopNotices(): DesktopNoticeBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { pdmuxDesktop?: { notifications?: DesktopNoticeBridge } }).pdmuxDesktop?.notifications;
}

export function browserPermission(): BrowserPermission {
  if (typeof window === "undefined" || typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

/** Asks the browser; call it only from the person's click. */
export async function requestBrowserPermission(): Promise<BrowserPermission> {
  if (browserPermission() === "unsupported") return "unsupported";
  return Notification.requestPermission();
}

/**
 * Shows `notice`; `onClick` runs when the person clicks a browser notification (the desktop's
 * click comes back through `DesktopNoticeBridge.onOpen` instead). False when nothing could show.
 *
 * In a browser the id is the notification's `tag`: several tabs of the app that show the same
 * notice replace each other, so the person sees one.
 */
export async function presentNotice(notice: ShownNotice, onClick: () => void): Promise<boolean> {
  const desktop = desktopNotices();
  if (desktop) {
    const result = await desktop.show(notice).catch(() => "failed");
    return result === "shown" || result === "duplicate";
  }
  if (browserPermission() !== "granted") return false;
  const shown = new Notification(notice.title, { body: notice.body, tag: notice.id });
  shown.onclick = () => {
    window.focus();
    onClick();
    shown.close();
  };
  return true;
}
