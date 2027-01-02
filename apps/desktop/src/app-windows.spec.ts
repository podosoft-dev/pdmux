import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";
import ts from "typescript";
import { PAGE_WINDOW_ARGUMENT, PageWindows, besideWindow, signInEnded, movesWithin, signInPageShown, type PageWindow } from "./app-windows.js";

const FIRST = "http://127.0.0.1:51001", SECOND = "http://127.0.0.1:62002";
const MINE = "11111111-1111-4111-8111-111111111111", THEIRS = "22222222-2222-4222-8222-222222222222";

type Listener = (event: unknown, url: string, isMainFrame: boolean) => void;

/** A window as Electron has it: destroying one tells who listens, and nothing can be asked of it afterwards. */
class FakeWindow implements PageWindow {
  readonly loaded: string[] = [];
  gone = false;
  private readonly closed: Array<() => void> = [];
  private readonly heard = new Map<string, Listener>();
  readonly webContents = { on: (event: string, listener: Listener): unknown => this.heard.set(event, listener) };

  constructor(private readonly answer: () => Promise<void>) {}
  once(_event: "closed", listener: () => void): unknown { return this.closed.push(listener); }
  /** `did-navigate` comes before the promise settles, and after a failed load not at all. */
  async loadURL(url: string): Promise<void> {
    if (this.gone) throw new Error("Object has been destroyed");
    this.loaded.push(url);
    await this.answer();
    if (!this.gone) this.loads(url);
  }
  destroy(): void {
    if (this.gone) throw new Error("Object has been destroyed");
    this.gone = true;
    for (const listener of this.closed) listener();
  }
  /** The page changes its address by itself, as a SvelteKit page does. Electron 44 still tells of it after `destroy`. */
  goes(url: string, mainFrame = true): void { this.heard.get("did-navigate-in-page")!({}, url, mainFrame); }
  /** Another document is loaded. */
  loads(url: string): void { this.heard.get("did-navigate")!({}, url, true); }
}

/** What a page loads takes a moment; its window is there from the start. */
const loaded = (): Promise<void> => Bun.sleep(0);

function app(answer: () => Promise<void> = () => Promise.resolve()) {
  const state = { appUrl: FIRST, made: [] as FakeWindow[], first: [] as string[], failed: [] as unknown[] };
  const pages = new PageWindows<FakeWindow>({
    make: () => { const window = new FakeWindow(answer); state.made.push(window); return window; },
    appUrl: () => state.appUrl,
    toFirst: (path) => state.first.push(path),
    failed: (error) => state.failed.push(error),
  });
  return { pages, state };
}

describe("[TC-PDDESKTOP-108] a page in a window of its own", () => {
  it("opens at the app's address, and is known as the app's while it is open", () => {
    const { pages, state } = app();
    pages.open(`/terminal?host=${MINE}&session=main`);
    pages.open(`/git/${THEIRS}/repo`);
    expect(state.made.map((window) => window.loaded)).toEqual([[`${FIRST}/terminal?host=${MINE}&session=main`], [`${FIRST}/git/${THEIRS}/repo`]]);
    expect(state.made.map((window) => pages.has(window.webContents))).toEqual([true, true]);
    expect([pages.has({}), pages.has(null)]).toEqual([false, false]);
    state.made[0]!.destroy();
    expect(state.made.map((window) => pages.has(window.webContents))).toEqual([false, true]);
  });

  it("is placed beside the window it came from, inside the screen", () => {
    const screen = { x: 0, y: 25, width: 1512, height: 900 }, opener = { x: 20, y: 40, width: 1440, height: 860 };
    const first = besideWindow(opener, screen, 0);
    // The next one does not cover it.
    expect(besideWindow(opener, screen, 1)).not.toEqual(first);
    for (const from of [opener, { ...opener, x: 1400, y: 800 }, { ...opener, x: -900, y: -300 }]) {
      for (const open of [0, 3, 40]) {
        const { x, y, width, height } = besideWindow(from, screen, open);
        expect([x >= screen.x, y >= screen.y, x + width <= screen.x + screen.width, y + height <= screen.y + screen.height]).toEqual([true, true, true, true]);
      }
    }
    const small = { x: 0, y: 0, width: 800, height: 500 };
    expect(besideWindow(first, small, 0)).toEqual(small);
  });
});

describe("[TC-PDDESKTOP-109] what a window of its own finds of the app", () => {
  /** What the real preload puts on the page of a window made with these arguments. */
  function bridge(...argv: string[]): { has: string[]; preferences: string[] } {
    const source = readFileSync(new URL("./preload.cts", import.meta.url), "utf8");
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    let exposed: object = {};
    const electron = { contextBridge: { exposeInMainWorld: (_key: string, value: object): void => { exposed = value; } } };
    new Script(outputText).runInNewContext({ exports: {}, process: { platform: "darwin", argv }, require: () => electron });
    return { has: Object.keys(exposed).sort(), preferences: Object.keys((exposed as { preferences?: object }).preferences ?? {}) };
  }

  it("is the terminal's look and nothing of signing in, settings, notices or files", () => {
    expect(bridge("--pdmux-local-runtime=1", PAGE_WINDOW_ARGUMENT)).toEqual({ has: ["isDesktop", "platform", "preferences"], preferences: ["read"] });
    // A window on a remote server has no local runtime, whose file the preferences are.
    expect(bridge(PAGE_WINDOW_ARGUMENT)).toEqual({ has: ["isDesktop", "platform"], preferences: [] });
  });

  it("the first window keeps all it had", () => {
    expect(bridge("--pdmux-local-runtime=1")).toEqual({ has: ["actions", "connection", "isDesktop", "localAgent", "notifications", "platform", "preferences", "serverLink", "transfers"], preferences: ["read", "save"] });
    expect(bridge()).toEqual({ has: ["isDesktop", "notifications", "platform", "transfers"], preferences: [] });
  });
});

describe("[TC-PDDESKTOP-109] a window of its own stays on its page", () => {
  it("another page of the app opens in the first window, once, and this one closes", async () => {
    const { pages, state } = app();
    pages.open(`/terminal?host=${MINE}`);
    await loaded();
    state.made[0]!.goes(`${FIRST}/workflows/runs/7?tab=log`);
    state.made[0]!.goes(`${FIRST}/workflows/runs/7?tab=result`);
    expect([state.first, state.made[0]!.gone]).toEqual([["/workflows/runs/7?tab=log"], true]);
  });

  it("the first window that went there and back again has moved, and one that hears nothing has not", async () => {
    const first = new EventEmitter();
    const moved = movesWithin(first, 20);
    first.emit("did-navigate-in-page", {}, `${FIRST}/hosts`, true);
    first.emit("did-navigate-in-page", {}, `${FIRST}/terminals`, true);
    expect([await moved, await movesWithin(first, 20)]).toEqual([true, false]);
    const loads = movesWithin(first, 20);
    first.emit("did-navigate", {}, `${FIRST}/hosts`);
    expect(await loads).toBe(true);
    expect(first.eventNames()).toEqual([]);
  });

  it("its own address may change, and a frame inside it says nothing about the window", async () => {
    const { pages, state } = app();
    pages.open(`/terminal?host=${MINE}`);
    await loaded();
    state.made[0]!.goes(`${FIRST}/terminal?host=${MINE}&label=build`);
    state.made[0]!.goes(`${FIRST}/files/preview`, false);
    expect([state.first, state.made[0]!.gone]).toEqual([[], false]);
  });

  it("a server that asks for a sign-in first is let through to the page", async () => {
    const { pages, state } = app();
    pages.open(`/terminal?host=${MINE}`);
    await loaded();
    const window = state.made[0]!;
    window.loads(`${FIRST}/login?redirect=%2Fterminal`);
    window.goes(`${FIRST}/setup-2fa`);
    expect([state.first, window.gone]).toEqual([[], false]);
    window.goes(`${FIRST}/terminal?host=${MINE}`);
    window.goes(`${FIRST}/hosts`);
    expect([state.first, window.gone]).toEqual([["/hosts"], true]);
  });
});

describe("[TC-PDDESKTOP-110] windows of their own follow the app", () => {
  it("move to the restarted runtime, each to the page it shows now", async () => {
    const { pages, state } = app();
    pages.open(`/terminal?host=${MINE}&session=old`);
    pages.open(`/git/${MINE}/one`);
    await loaded();
    state.made[0]!.goes(`${FIRST}/terminal?host=${MINE}&session=renamed`);
    state.made[1]!.destroy();
    state.appUrl = SECOND;
    pages.follow();
    // The page of the address before is still there for a moment, and what it does is no way out of the window.
    state.made[0]!.goes(`${FIRST}/terminal?host=${MINE}&label=late`);
    expect(state.made.map((window) => window.loaded.slice(1))).toEqual([[`${SECOND}/terminal?host=${MINE}&session=renamed`], []]);
    expect([state.first, state.made[0]!.gone]).toEqual([[], false]);
  });

  it("close with the server connection they came from, and a terminal of this computer stays", async () => {
    const { pages, state } = app();
    for (const path of [`/terminal?host=${MINE}`, `/terminal?host=${THEIRS}`, `/git/${THEIRS}/repo`, `/git/${MINE}/repo`]) pages.open(path);
    await loaded();
    // The Git page changes its computer by itself.
    state.made[3]!.goes(`${FIRST}/git/${THEIRS}/other`);
    pages.endConnection(MINE);
    expect(state.made.map((window) => window.gone)).toEqual([false, true, true, true]);
    // Which computer this is may not be known: then no window is taken for one of it.
    pages.endConnection(undefined);
    expect(state.made.map((window) => window.gone)).toEqual([true, true, true, true]);
  });

  it("close with it also when another document took the place of their page", async () => {
    const { pages, state } = app();
    pages.open(`/terminal?host=${MINE}`);
    await loaded();
    state.made[0]!.loads(`${FIRST}/terminals`);
    expect(state.made[0]!.gone).toBe(false);
    pages.endConnection(MINE);
    expect(state.made[0]!.gone).toBe(true);
  });

  it("one that is still loading is known by the page it was opened for", () => {
    const { pages, state } = app();
    pages.open(`/terminal?host=${MINE}`);
    pages.open(`/terminal?host=${THEIRS}`);
    pages.endConnection(MINE);
    expect(state.made.map((window) => window.gone)).toEqual([false, true]);
  });

  it("only the server's end of a sign-in counts as one the app was not told of", () => {
    const answer = { local: true, signedIn: false, signInEnded: true, connected: false };
    expect(signInEnded(answer)).toBe(true);
    // Away, signed out by the person, before the profile is attached, and no answer at all.
    for (const other of [{ ...answer, signedIn: true, signInEnded: false }, { ...answer, signInEnded: false }, {}, null, undefined, "502"]) expect(signInEnded(other)).toBe(false);
  });

  it("on a remote server the sign-in is the first window's page: the one it shows after a sign-out says so", () => {
    expect([`${FIRST}/login`, `${FIRST}/login?reason=idle`].map(signInPageShown)).toEqual([true, true]);
    expect([`${FIRST}/`, `${FIRST}/terminals`, `${FIRST}/terminal?host=login`, `${FIRST}/login/help`, "about:blank", ""].map(signInPageShown)).toEqual([false, false, false, false, false, false]);
  });

  it("close with the first window", () => {
    const { pages, state } = app();
    pages.open(`/terminal?host=${MINE}`);
    pages.open(`/git/${THEIRS}/repo`);
    pages.closeAll();
    expect(state.made.map((window) => window.gone)).toEqual([true, true]);
    pages.closeAll();
  });

  it("a page that cannot be loaded is written down, and its window closed meanwhile is no failure", async () => {
    let refuse = (_error: Error): void => undefined;
    const { pages, state } = app(() => new Promise((_resolve, reject) => { refuse = reject; }));
    pages.open(`/terminal?host=${MINE}`);
    refuse(new Error("ERR_CONNECTION_REFUSED"));
    await Bun.sleep(0);
    expect(state.failed.map(String)).toEqual(["Error: ERR_CONNECTION_REFUSED"]);
    pages.open(`/terminal?host=${MINE}`);
    state.made[1]!.destroy();
    refuse(new Error("ERR_ABORTED"));
    await Bun.sleep(0);
    expect(state.failed).toHaveLength(1);
  });
});
