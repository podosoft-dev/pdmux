import { ownPage, type OwnPage } from "./security.js";

/** Tells the preload of a page's window what it is: such a window gets less of the app than the first one. */
export const PAGE_WINDOW_ARGUMENT = "--pdmux-page-window=1";

interface Rectangle { x: number; y: number; width: number; height: number }

/** The part of Electron's `BrowserWindow` used here. */
export interface PageWindow {
  readonly webContents: {
    on(event: "did-navigate", listener: (event: unknown, url: string) => void): unknown;
    on(event: "did-navigate-in-page", listener: (event: unknown, url: string, isMainFrame: boolean) => void): unknown;
  };
  loadURL(url: string): Promise<void>;
  once(event: "closed", listener: () => void): unknown;
  destroy(): void;
}

export interface PageWindowsOptions<Window> {
  /** A new window with the guards of the first one. */
  make: () => Window;
  /** ⚠ Asked each time: a runtime that was started again has another address. */
  appUrl: () => string;
  /** Opens a page of the app in the first window. */
  toFirst: (path: string) => void;
  failed: (error: unknown) => void;
}

interface Shown {
  /** The page the window was last seen on. */
  page: OwnPage;
  /** Whether it is on that page: it may still be loading it, or show another document, such as a server's sign-in page that leads to it. */
  at: "loading" | "page" | "elsewhere";
}

/**
 * The windows besides the first one, each with one terminal or one repository.
 *
 * ⚠ THE FIRST WINDOW REMAINS THE APP: signing in, settings, notices and file transfers are its alone. So a
 * window here that goes to another page of the app would show controls that do nothing; the first window
 * opens that page instead, and this one closes.
 */
export class PageWindows<Window extends PageWindow> {
  private readonly windows = new Map<Window, Shown>();

  constructor(private readonly options: PageWindowsOptions<Window>) {}

  get size(): number { return this.windows.size; }

  /** Whether web contents that ask for something are those of a window here. */
  has(contents: unknown): boolean {
    return [...this.windows.keys()].some((window) => window.webContents === contents);
  }

  open(path: string): void {
    const page = ownPage(new URL(path, this.options.appUrl()).href, this.options.appUrl());
    if (!page) return;
    const window = this.options.make();
    const shown: Shown = { page, at: "loading" };
    this.windows.set(window, shown);
    window.once("closed", () => this.windows.delete(window));
    const moved = (url: string): boolean => {
      const now = ownPage(url, this.options.appUrl());
      if (now) shown.page = now;
      return now !== null;
    };
    // Another document: also the sign-in page a server may put in between.
    window.webContents.on("did-navigate", (_event, url) => { shown.at = moved(url) ? "page" : "elsewhere"; });
    window.webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
      // ⚠ Also told of a window that was closed a moment ago, and of the page that `load` is about to replace.
      if (!isMainFrame || !this.windows.has(window) || shown.at === "loading") return;
      if (moved(url)) { shown.at = "page"; return; }
      if (shown.at !== "page") return;
      const { pathname, search } = new URL(url);
      this.options.toFirst(pathname + search);
      window.destroy();
    });
    this.load(window, shown);
  }

  /** The runtime has another address: each window goes to its page there. */
  follow(): void {
    for (const [window, shown] of this.windows) this.load(window, shown);
  }

  /**
   * The server connection is over or becomes another one (signed out, another account or workspace). What
   * belongs to it goes, as it goes from the first window; the computer the app runs on stays usable.
   */
  endConnection(thisComputer: string | undefined): void {
    for (const [window, { page, at }] of [...this.windows]) if (at === "elsewhere" || page.hostId !== thisComputer) window.destroy();
  }

  closeAll(): void {
    for (const window of [...this.windows.keys()]) window.destroy();
  }

  private load(window: Window, shown: Shown): void {
    shown.at = "loading";
    window.loadURL(new URL(shown.page.path, this.options.appUrl()).href).catch((error: unknown) => {
      // Closing a window ends what it was loading.
      if (this.windows.has(window)) this.options.failed(error);
    });
  }
}

/**
 * Whether the local API (`GET /desktop/status`) says that the server ended the sign-in. It finds that out by
 * itself while the app runs, and tells its pages but not the app.
 */
export function signInEnded(status: unknown): boolean {
  return typeof status === "object" && status !== null && (status as { signInEnded?: unknown }).signInEnded === true;
}

/** Whether an address of the first window is the sign-in page, where signing out leads on a remote server. */
export function signInPageShown(url: string): boolean {
  return URL.canParse(url) && new URL(url).pathname === "/login";
}

/** Whether a window goes to any page within a time. ⚠ Its address does not say so: a person can have gone back meanwhile. */
export function movesWithin(contents: Pick<NodeJS.EventEmitter, "on" | "off">, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (moved: boolean) => (): void => {
      clearTimeout(timer);
      contents.off("did-navigate", yes).off("did-navigate-in-page", yes);
      resolve(moved);
    };
    const yes = settle(true), timer = setTimeout(settle(false), ms);
    contents.on("did-navigate", yes).on("did-navigate-in-page", yes);
  });
}

const SIZE = { width: 1000, height: 700 };
const STEP = 32;

/** Where a new window goes: a step away from the one it came from, and from the `open` others, inside the screen. */
export function besideWindow(opener: Rectangle, workArea: Rectangle, open: number): Rectangle {
  const width = Math.min(SIZE.width, workArea.width), height = Math.min(SIZE.height, workArea.height);
  const step = STEP * (1 + (open % 6));
  const inside = (value: number, from: number, room: number): number => Math.max(from, Math.min(value, from + room));
  return { x: inside(opener.x + step, workArea.x, workArea.width - width), y: inside(opener.y + step, workArea.y, workArea.height - height), width, height };
}
