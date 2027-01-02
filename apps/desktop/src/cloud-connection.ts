import { createHash } from "node:crypto";
import { authorizationCode } from "./auth-code.js";
import { app, ipcMain, safeStorage, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { createAuthClient } from "better-auth/client";
import { electronClient } from "@better-auth/electron/client";
import { DESKTOP_PROTOCOL_VERSION, DESKTOP_SCHEME } from "@pdmux/desktop-protocol";
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { StackManager } from "./stack-manager.js";
import { logError } from "./log.js";
import { COOKIE_STORAGE_KEY, connectFailure, inAnotherWorkspace, reconnectDelayMs, withoutStoredExpiry, workspaceLeft } from "./cloud-session.js";
import { signInEnded } from "./app-windows.js";

const sessionCipher = {
  encrypt: (value: string) => safeStorage.encryptString(value),
  decrypt: (value: Buffer) => safeStorage.decryptString(value),
};

/** ⚠ WITH A LIMIT ON EVERY REQUEST, its answer's body too: a server that takes one and never answers held the app for ever. */
function cloudClient(url: string, values: Map<string, unknown>, save: () => void, timeoutMs: number) {
  const limited = (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> =>
    fetch(input, { ...init, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(init?.signal ? [init.signal] : [])]) });
  return createAuthClient({ baseURL: url, fetchOptions: { customFetchImpl: limited }, plugins: [electronClient({
    clientID: "pdmux-desktop", signInURL: `${url}/desktop/connect`, protocol: DESKTOP_SCHEME,
    userImageProxy: { enabled: false },
    // The cookie jar is read without the expiry it was stored with: see `cloud-session.ts`.
    storage: {
      getItem: key => key === COOKIE_STORAGE_KEY && safeStorage.isEncryptionAvailable() ? withoutStoredExpiry(values.get(key), sessionCipher) : values.get(key),
      setItem: (key, value) => { values.set(key, value); save(); },
    },
  })] });
}
/** What the server link (`server-link.ts`) hears about the server session. */
export interface CloudConnectionHooks {
  /** The embedded API connected (sign-in, saved session restored, workspace switched). */
  connected(): void;
  /** The session is about to be dropped or replaced: the link is removed while it still works. */
  beforeSessionEnds(): Promise<unknown>;
  /** The server ended the session (401); it can no longer be used. */
  sessionEnded(): void;
}
const noHooks: CloudConnectionHooks = { connected: () => undefined, beforeSessionEnds: () => Promise.resolve(), sessionEnded: () => undefined };

/** The longest any request to the server waits for its answer. */
const SERVER_TIMEOUT_MS = 15_000;

export class CloudConnection {
  private client?: ReturnType<typeof cloudClient>;
  private url = "";
  private values = new Map<string, unknown>();
  private generation = 0;
  /** A workspace is being chosen by hand, and how often that was done: `connectionOver` needs both. */
  private switching = 0;
  private switches = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  /** Moves with every automatic connect, and when a switch by hand takes its place. */
  private attempt = 0;
  private write = Promise.resolve();
  private readonly file: string;
  constructor(private readonly window: BrowserWindow, private readonly stack: StackManager, private appUrl: string, userData: string, profileId: string, private readonly beforeConnect: () => Promise<unknown>, private readonly defaultServer: string, private readonly hooks: CloudConnectionHooks = noHooks, private readonly timeoutMs = SERVER_TIMEOUT_MS) {
    this.file = join(userData, `cloud-session-${createHash("sha256").update(profileId).digest("hex")}.encrypted`);
  }
  /** The signed-in server's origin, or null: where a relayed notice's server page may open. */
  serverOrigin(): string | null {
    return this.client?.getCookie() && this.url ? this.url : null;
  }
  signedIn(): boolean { return Boolean(this.client?.getCookie()); }
  /**
   * A request to the signed-in server, made from this process with its session. The server link
   * uses it so the link's token goes from the server's answer straight to the link's 0600 config.
   */
  async serverRequest(method: "POST" | "DELETE", path: string, body: object): Promise<Response> {
    const cookie = this.client?.getCookie();
    if (!cookie || !this.url) throw new Error("Sign in first");
    return fetch(`${this.url}/api${path}`, { method, headers: { cookie, origin: this.url, "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(15_000) });
  }
  /** Resolves to what the local API says of the connection it made. */
  private async connected(): Promise<unknown> {
    if (!this.client?.getCookie()) return undefined;
    const status = await this.stack.control("connect", { url: this.url, cookie: this.client.getCookie() });
    this.hooks.connected();
    return status;
  }
  private createClient(): ReturnType<typeof cloudClient> {
    const generation = this.generation;
    return cloudClient(this.url, this.values, () => { if (generation === this.generation) this.persist(); }, this.timeoutMs);
  }
  private secureStorage(): boolean {
    return safeStorage.isEncryptionAvailable() && (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
  }
  private persist(): void {
    if (!this.secureStorage()) return;
    const data = safeStorage.encryptString(JSON.stringify({ url: this.url, values: [...this.values] }));
    this.write = this.write.then(async () => {
      const temporary = `${this.file}.tmp`;
      await writeFile(temporary, data, { mode: 0o600 }); await rename(temporary, this.file);
    }).catch(() => undefined);
  }
  private requireSender(event: IpcMainInvokeEvent): void {
    if (event.sender !== this.window.webContents || event.senderFrame !== this.window.webContents.mainFrame || new URL(event.senderFrame.url).origin !== new URL(this.appUrl).origin) throw new Error("Desktop origin required");
  }
  async initialize(): Promise<void> {
    let usable = false;
    ipcMain.handle("pdmux:connection:connect", async (event, url: unknown) => {
      this.requireSender(event);
      url ??= this.defaultServer;
      if (typeof url !== "string") throw new Error("Invalid server");
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) throw new Error("Use an HTTPS server origin");
      const generation = ++this.generation;
      const response = await fetch(`${parsed.origin}/api/desktop/capabilities`, { signal: AbortSignal.timeout(15_000), redirect: "error" });
      const capabilities: unknown = response.ok ? await response.json() : null;
      if (!capabilities || typeof capabilities !== "object" || !("version" in capabilities) || capabilities.version !== DESKTOP_PROTOCOL_VERSION || !("local" in capabilities) || capabilities.local !== false) throw new Error("The server does not support desktop connections");
      if (generation !== this.generation) throw new Error("Desktop connection was cancelled");
      await this.beforeConnect();
      if (generation !== this.generation) throw new Error("Desktop connection was cancelled");
      // ⚠ No link removal here: signing in again as the same account keeps the installed link, and
      // the link compares the new target with the one it recorded (another account or server is
      // removed before a new link is made).
      await this.stack.control("disconnect");
      if (generation !== this.generation) throw new Error("Desktop connection was cancelled");
      this.values = new Map();
      this.url = parsed.origin;
      this.client = this.createClient();
      this.persist();
      await this.client.requestAuth();
      return { pending: true, persistent: this.secureStorage() };
    });
    ipcMain.handle("pdmux:connection:authenticate", async (event, token: unknown) => {
      this.requireSender(event);
      await this.authenticate(authorizationCode(token)); return { connected: true };
    });
    ipcMain.handle("pdmux:connection:workspace", async (event, organizationId: unknown) => {
      this.requireSender(event);
      if (organizationId !== null && (typeof organizationId !== "string" || organizationId.length > 128)) throw new Error("Invalid workspace");
      const client = this.client; const generation = this.generation;
      if (!client) throw new Error("Sign in first");
      this.switching += 1;
      try { return await this.switchWorkspace(client, generation, organizationId); }
      finally { this.switching -= 1; this.switches += 1; }
    });
    ipcMain.handle("pdmux:connection:disconnect", async event => {
      this.requireSender(event);
      // Remove the link and tell the server while the session still works.
      await this.hooks.beforeSessionEnds();
      this.generation += 1;
      const client = this.client; this.client = undefined;
      await this.stack.control("disconnect");
      try { await client?.signOut(); } finally { this.values = new Map(); this.persist(); }
      return { connected: false };
    });
    ipcMain.handle("pdmux:connection:open", async (event, page: unknown) => {
      this.requireSender(event);
      if (!this.client?.getCookie() || (page !== "account" && page !== "admin")) throw new Error("Sign in and choose a supported account page");
      await shell.openExternal(new URL(`/${page}`, this.url).href);
    });
    if (this.secureStorage()) {
      try {
        const saved = JSON.parse(safeStorage.decryptString(await readFile(this.file))) as { url: string; values: Array<[string, unknown]> };
        const url = new URL(saved.url);
        if (url.protocol === "https:" && saved.url === url.origin) {
          this.url = url.origin;
          for (const [key, value] of saved.values) this.values.set(key, value);
          this.client = this.createClient();
          // Read here: a keychain that cannot open the cookie throws, and that is no sign-in either.
          usable = Boolean(this.client.getCookie());
        }
      } catch { this.client = undefined; /* An unreadable keychain never prevents local use. */ }
    }
    await (usable ? this.resume() : this.withoutSession());
  }
  /**
   * Whether the connection the local API had is over, by its status (`read`). When the server moved this sign-in to
   * another workspace by itself (`workspaceLeft`), it is connected again with the same sign-in, as after a switch, and
   * the link of this computer follows (`connected`).
   *
   * ⚠ AN ANSWER THAT WAS ON ITS WAY DURING A SWITCH BY HAND IS ABOUT THE CONNECTION BEFORE IT. Taken for the present
   * one it started a second connect beside the switch's own, and closed the windows opened in the new workspace.
   */
  async connectionOver(read: () => Promise<unknown>): Promise<boolean> {
    const { generation, switches } = this;
    const status = await read();
    if (this.switching || switches !== this.switches || generation !== this.generation) return false;
    const left = workspaceLeft(status);
    if (left) this.reconnect(generation, 0);
    return left || signInEnded(status);
  }
  private async switchWorkspace(client: ReturnType<typeof cloudClient>, generation: number, organizationId: string | null): Promise<{ connected: boolean }> {
    // The link belongs to the workspace it was made in: end it there, before switching.
    await this.hooks.beforeSessionEnds();
    // ⚠ NOT "disconnect": nobody signs out here. That hid the server's hosts and showed the signed-out
    // layouts until the switch was through, and for good when the app was closed or offline meanwhile.
    // An automatic connect still under way is cut off by it, and must not be repeated beside the one below.
    this.attempt += 1;
    await this.stack.control("pause");
    clearTimeout(this.reconnectTimer);
    // Without a network, and when the time is up, this throws instead of answering with an error.
    const result = await client.$fetch("/organization/set-active", { method: "POST", body: { organizationId } }).catch(() => null);
    if (!result || result.error || generation !== this.generation) {
      // The sign-in still holds in the workspace it was in, and its connection was paused: without
      // this the server's hosts stay offline until the app is started again. ⚠ A REQUEST WITHOUT AN ANSWER MAY
      // HAVE BEEN CARRIED OUT: the app goes on in the workspace the server names now, whichever that is.
      if (generation === this.generation) this.reconnect(generation, 0);
      throw new Error("Workspace selection failed");
    }
    this.persist();
    let status: unknown;
    try { status = await this.connected(); }
    catch (error) { this.connectFailed(generation, 0, error); throw error; }
    if (generation !== this.generation) throw new Error("Desktop connection was cancelled");
    // ⚠ THE ANSWER TO THE CHANGE IS NO PROOF OF IT: it once said yes while the server stayed in the workspace
    // it was in. The app is connected to that one now, and goes on there.
    if (inAnotherWorkspace(status, organizationId)) throw new Error("The server is in another workspace");
    return { connected: true };
  }
  /** Uses the sign-in this shell holds: at launch, and after the local API was started again. Never waits for the server. */
  private async resume(): Promise<void> {
    // Before the first connect, which may find no network: an app updated from one that did not store
    // whether it is signed in learns it from this.
    await this.stack.control("saved-session").catch((error: unknown) => logError("Tell the local API there is a server sign-in", error));
    this.reconnect(this.generation, 0);
  }
  /**
   * Tells the local API that there is no sign-in to use. ⚠ IT CANNOT KNOW BY ITSELF: it keeps showing
   * the server's hosts while the server is away, and a sign-in that is missing, unreadable or without
   * a cookie looked exactly like that, for ever.
   */
  private async withoutSession(): Promise<void> {
    await this.stack.control("signed-out").catch((error: unknown) => logError("Tell the local API there is no server sign-in", error));
  }
  /**
   * Connect the saved session, and keep trying while it fails for a reason that can pass.
   *
   * ⚠ ONE ATTEMPT AT LAUNCH WAS NOT ENOUGH. A launch with no network yet, or during a server
   * deploy, failed once, the error was swallowed, and the app stayed offline until it was
   * restarted — with every server host shown disconnected and nothing saying why. A 401 stops
   * the loop: the server ended the session and only signing in again can help. Any user action
   * on the connection bumps `generation`, which cancels a pending attempt.
   */
  private reconnect(generation: number, attempt: number): void {
    clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined;
    const client = this.client;
    if (generation !== this.generation || !client?.getCookie()) return;
    const mine = ++this.attempt;
    void this.stack.control("connect", { url: this.url, cookie: client.getCookie() }).then(() => {
      if (generation === this.generation) this.hooks.connected();
    }, (error: unknown) => {
      // ⚠ A sign-in the server ended is heard either way: nothing else would say it.
      if (mine === this.attempt || connectFailure(error) === "signed-out") this.connectFailed(generation, attempt, error);
    });
  }
  private connectFailed(generation: number, attempt: number, error: unknown): void {
    if (generation !== this.generation) return;
    if (connectFailure(error) === "signed-out") { this.hooks.sessionEnded(); return; }
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.reconnect(generation, attempt + 1), reconnectDelayMs(attempt));
  }
  async handleUrl(value: string): Promise<void> {
    const url = new URL(value);
    if (url.protocol !== `${DESKTOP_SCHEME}:` || `/${url.hostname}${url.pathname}` !== "/auth/callback" || !url.hash.startsWith("#token=")) return;
    await this.authenticate(url.hash.slice(7)); this.window.show(); this.window.focus();
  }
  private async authenticate(token: string): Promise<void> {
    if (!this.client) throw new Error("Start the server login first");
    const client = this.client; const generation = this.generation;
    const result = await client.authenticate({ token: authorizationCode(token) });
    if (generation !== this.generation) { await client.signOut().catch(() => undefined); throw new Error("Desktop connection was cancelled"); }
    if (result.error) throw new Error("Desktop authorization failed");
    await this.connected();
    this.persist();
    this.window.webContents.send("pdmux:connection:changed");
  }
  /**
   * The local runtime was started again at another address: it is told whether there is a sign-in, as at
   * launch. ⚠ IT DOES NOT FAIL WHILE THE SERVER IS AWAY: the window is opened after this, and local use
   * never depends on the server. `reconnect` keeps trying.
   */
  async setAppUrl(url: string): Promise<void> {
    this.appUrl = url;
    await (this.client?.getCookie() ? this.resume() : this.withoutSession());
  }
  close(): void {
    this.generation += 1; clearTimeout(this.reconnectTimer);
    for (const name of ["connect", "authenticate", "workspace", "disconnect", "open"]) ipcMain.removeHandler(`pdmux:connection:${name}`);
  }
}

export function registerDesktopProtocol(): void {
  if (app.isPackaged) app.setAsDefaultProtocolClient(DESKTOP_SCHEME);
}
