import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { logError } from "./log.js";

/**
 * The server link: while this desktop is signed in to a server, a second copy of its agent runs
 * as a per-user background service and keeps this computer reachable from that server's web when
 * the app is closed (docs/DESKTOP.md "Server link"). This module decides when to create, keep,
 * refresh and remove it. Everything outside the decision (processes, files, HTTP) is injected.
 *
 * ⚠ THE TOKEN'S ONLY PATH IS: the server's HTTPS answer to `POST /desktop/link` → this (the main)
 * process → the link's 0600 config. It is never an argument, a log line, an error message, an
 * IPC payload or a row in the local database. The embedded API is asked only for what is not
 * secret (which server row is this computer's), and the main process makes the call itself with
 * the server session it already holds. That is the shortest path: the API would add a process and
 * a loopback hop for a value it has no use for.
 */

/** Which server row is this computer, as the embedded API's sync mapped it. Nothing secret. */
export interface ServerLinkTarget {
  serverUrl: string;
  /** The server account and workspace the desktop is signed in to. A different one is a different link. */
  accountKey: string;
  /** Who is signed in there: one person has an account key for each workspace. */
  userId: string;
  deviceId: string;
  /** The desktop record key of the embedded host. */
  key: string;
  /** The server's host row for it. */
  hostId: string;
}

/** The embedded agent this link mirrors: its files, binary and environment. */
export interface EmbeddedAgent {
  /** The embedded agent's own profile directory; the link's files go beside its config. */
  directory: string;
  configPath: string;
  stateDirectory: string;
  executable: string;
  environment: NodeJS.ProcessEnv;
}

export interface RunResult { code: number | null; stdout: string; stderr: string }

/** A server and one workspace of one account on it. */
export type ServerLinkAccount = Pick<ServerLinkTarget, "serverUrl" | "accountKey" | "userId">;

export interface ServerLinkDependencies {
  run: (executable: string, args: readonly string[], environment: NodeJS.ProcessEnv) => Promise<RunResult>;
  readFile: (path: string) => Promise<Buffer>;
  /** Writes atomically with the given mode. */
  writeFile: (path: string, data: string, mode: number) => Promise<void>;
  remove: (path: string) => Promise<void>;
  /** Where the setting is kept: known as soon as the profile is, before the embedded agent is ready. */
  settingFile: () => string | undefined;
  /** The embedded agent once it is ready; undefined while it starts or after it failed. */
  agent: () => EmbeddedAgent | undefined;
  /** Whether the desktop holds a server session. */
  signedIn: () => boolean;
  /** The server and workspace the desktop is connected to; undefined while it is not connected. */
  account: () => Promise<ServerLinkAccount | undefined>;
  /** This computer's row on the server, or undefined until the first sync has mapped it. */
  target: () => Promise<ServerLinkTarget | undefined>;
  /** A request to the signed-in server with its session. */
  request: (method: "POST" | "DELETE", path: string, body: object) => Promise<Response>;
  log: typeof logError;
  sleep: (ms: number) => Promise<void>;
  platform: NodeJS.Platform;
}

export type ServerLinkPhase =
  | "off" | "signed-out" | "reachable" | "preparing" | "connected" | "installed" | "not-installed" | "blocked" | "error";
export type ServerLinkError =
  | "DESKTOP_LINK_UNSUPPORTED" | "DESKTOP_LINK_SERVER_UNREACHABLE" | "DESKTOP_LINK_SESSION_EXPIRED"
  | "DESKTOP_LINK_REFUSED" | "DESKTOP_LINK_INSTALL_FAILED" | "DESKTOP_LINK_LOCAL_AGENT" | "DESKTOP_LINK_PLATFORM";
export interface ServerLinkStatus {
  enabled: boolean;
  phase: ServerLinkPhase;
  code?: ServerLinkError;
  /** The local service was removed but the server could not be told; it ends the link when it notices. */
  serverNotTold?: boolean;
}

const setting = z.object({ enabled: z.boolean() });
/** What this desktop remembers about the link it made, beside the link's config. Nothing secret. */
const record = z.object({ serverUrl: z.string(), accountKey: z.string(), userId: z.string().optional(), deviceId: z.string(), key: z.string(), hostId: z.string(), revokePending: z.boolean().optional() });
type LinkRecord = z.infer<typeof record>;
/**
 * What a removal does about the server. `tell`: `DELETE /desktop/link` now. `remember`: the server
 * still lists the link and is told the next time this account is signed in to it. `forget`: the
 * server already ended it (blocked), or it is another person's or server's, which this session cannot tell.
 */
type Removal = "tell" | "remember" | "forget";
const linkStatus = z.object({ installed: z.boolean(), running: z.boolean(), connected: z.boolean() });
const minted = z.object({ hostId: z.string(), token: z.string().min(1) });

const CONFIG = "link.json";
const RECORD = "link-desktop.json";
export const LINK_SETTING_FILE = "link-setting.json";
/** How long a kept or new link gets to say the server accepted it before the status says "not connected". */
const CONNECT_WAIT_MS = 15_000;
const POLL_MS = 500;

class LinkFailure extends Error {
  constructor(readonly code: ServerLinkError, readonly phase: ServerLinkPhase = "error") { super(code); }
}

/**
 * The service instance name: one per profile directory, so two profiles (two `--user-data-dir`s, or
 * two local profiles in one) never share a service. It matches the agent's instance pattern
 * `^[a-z0-9][a-z0-9-]{0,15}$`.
 */
export function linkInstanceName(configPath: string): string {
  return `desk-${createHash("sha256").update(configPath).digest("hex").slice(0, 10)}`;
}

export function linkConfigPath(agent: Pick<EmbeddedAgent, "directory">): string { return join(agent.directory, CONFIG); }

/** The link's binary copy, as `link install` names it beside its config. */
function linkBinary(agent: EmbeddedAgent, platform: NodeJS.Platform): string {
  const name = `pdmux-link-${linkInstanceName(linkConfigPath(agent))}`;
  return join(agent.directory, platform === "win32" ? `${name}.exe` : name);
}

/**
 * Whether the session of `now` can end the link on its server: the same workspace, also at a new address of that
 * server, or another one there of the same person. A record from before `userId` does not say whose it is.
 */
const canTell = (known: LinkRecord, now: ServerLinkAccount): boolean =>
  known.accountKey === now.accountKey || (known.serverUrl === now.serverUrl && (known.userId ?? now.userId) === now.userId);
const sameAccount = (a: Pick<ServerLinkAccount, "serverUrl" | "accountKey">, b: ServerLinkAccount): boolean => a.serverUrl === b.serverUrl && a.accountKey === b.accountKey;
const sameTarget = (a: LinkRecord, b: ServerLinkTarget): boolean =>
  sameAccount(a, b) && a.deviceId === b.deviceId && a.key === b.key && a.hostId === b.hostId;

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    const parsed = z.object({ error: z.object({ code: z.string() }) }).safeParse(body);
    return parsed.success ? parsed.data.error.code : undefined;
  } catch { return undefined; }
}

export class ServerLink {
  private serial: Promise<unknown> = Promise.resolve();
  private current: ServerLinkStatus = { enabled: true, phase: "signed-out" };
  private enabled?: boolean;
  private busy = false;
  /** The server answered 401: the session is gone until the desktop connects again. */
  private expired = false;

  constructor(private readonly dependencies: ServerLinkDependencies) {}

  /** Every change runs one at a time: two reconciles must never mint twice. */
  private queue<T>(task: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => { this.busy = true; try { return await task(); } finally { this.busy = false; } };
    const next = this.serial.then(run, run);
    this.serial = next.catch(() => undefined);
    return next;
  }

  private async isEnabled(): Promise<boolean> {
    if (this.enabled !== undefined) return this.enabled;
    const file = this.dependencies.settingFile();
    if (!file) return true;
    try { this.enabled = setting.parse(JSON.parse((await this.dependencies.readFile(file)).toString("utf8"))).enabled; }
    catch { this.enabled = true; } // On by default; an unreadable file is the default too.
    return this.enabled;
  }

  /**
   * The status line. It never waits for a reconcile in progress (that can take as long as the
   * link's first connection): it answers with what is known and refreshes `link status` otherwise.
   */
  async status(): Promise<ServerLinkStatus> {
    const agent = this.dependencies.agent();
    this.current.enabled = await this.isEnabled();
    if (this.busy) return { ...this.current };
    return this.queue(async () => {
      if (agent && (this.current.phase === "connected" || this.current.phase === "installed")) {
        const state = await this.readStatus(agent).catch(() => undefined);
        if (state) this.current = { enabled: this.current.enabled, phase: state.installed ? (state.connected ? "connected" : "installed") : "not-installed" };
      } else if (agent && this.current.phase === "reachable") {
        const state = await this.readStatus(agent).catch(() => undefined);
        if (state && !state.installed) this.current = { enabled: this.current.enabled, phase: "signed-out" };
      }
      return { ...this.current };
    });
  }

  /**
   * Turns the setting on or off and applies it at once. The choice is saved first, also while the
   * embedded agent is still starting; the reconcile that follows its start applies it.
   */
  setEnabled(enabled: boolean): Promise<ServerLinkStatus> {
    return this.queue(async () => {
      this.enabled = enabled;
      const file = this.dependencies.settingFile();
      if (file) await this.dependencies.writeFile(file, `${JSON.stringify({ enabled })}\n`, 0o600);
      const agent = this.dependencies.agent();
      if (!agent) { this.current = { enabled, phase: enabled ? "preparing" : "off" }; return { ...this.current }; }
      return this.apply(agent);
    });
  }

  /**
   * Brings the link in line with the setting and the sign-in: at app start, after sign-in once the
   * first sync has mapped this computer, after a workspace switch and after an app update.
   */
  reconcile(): Promise<ServerLinkStatus> {
    return this.queue(() => this.apply(this.dependencies.agent()));
  }

  /** The desktop connected to the server again (sign-in, a restored session): reconcile with it. */
  connected(): Promise<ServerLinkStatus> {
    return this.queue(() => { this.expired = false; return this.apply(this.dependencies.agent()); });
  }

  private signedIn(): boolean { return this.dependencies.signedIn() && !this.expired; }

  /**
   * Removes the link because the person ends the session (signs out, switches the workspace): the
   * local service first, then `DELETE /desktop/link` while the session still works. When the server
   * cannot be reached the local service is still removed, the status says so, and the server is
   * told the next time this account signs in to it.
   */
  release(): Promise<ServerLinkStatus> {
    return this.queue(async () => {
      const agent = this.dependencies.agent();
      const enabled = await this.isEnabled();
      const told = await this.remove(agent, this.signedIn() ? "tell" : "remember");
      this.current = { enabled, phase: "signed-out", ...(told ? {} : { serverNotTold: true }) };
      return { ...this.current };
    });
  }

  /**
   * The server ended the session (401) without the person asking. ⚠ THE LINK STAYS. A session that
   * expired while the computer sat unused, or one this system cannot keep (Linux without a keyring),
   * must not take the computer off the server: that is the failure the link exists to remove, and
   * the server keeps a link past the sign-in that made it.
   */
  sessionEnded(): Promise<ServerLinkStatus> {
    return this.queue(() => { this.expired = true; return this.apply(this.dependencies.agent()); });
  }

  private async apply(agent: EmbeddedAgent | undefined): Promise<ServerLinkStatus> {
    const enabled = await this.isEnabled();
    const signedIn = this.signedIn();
    try {
      if (!signedIn) return await this.applySignedOut(agent, enabled);
      if (!agent) throw new LinkFailure("DESKTOP_LINK_LOCAL_AGENT");
      const target = await this.dependencies.target();
      const known = await this.readRecord(agent);
      if (!enabled) {
        // Told now when the person who made it is signed in there, in any workspace; otherwise when they next are.
        const account = known && (target ?? await this.dependencies.account());
        const told = await this.remove(agent, account && canTell(known, account) ? "tell" : "remember");
        this.current = { enabled, phase: "off", ...(told ? {} : { serverNotTold: true }) };
        return { ...this.current };
      }
      if (!["linux", "darwin", "win32"].includes(this.dependencies.platform)) throw new LinkFailure("DESKTOP_LINK_PLATFORM");
      this.current = { enabled, phase: "preparing" };
      if (!target) {
        // ⚠ THE WORKSPACE THE APP IS IN NOW MAY NEVER TAKE THIS COMPUTER: the link to the one it left goes
        // now, not when a new one is made. The same workspace without an answer yet is only not ready.
        const account = await this.dependencies.account();
        if (known && account && known.accountKey !== account.accountKey) await this.leave(agent, known, account);
        return { ...this.current };
      }
      const kept = await this.keep(agent, target);
      if (!kept) await this.create(agent, target);
      const state = await this.waitConnected(agent);
      this.current = { enabled, phase: state.installed ? (state.connected ? "connected" : "installed") : "not-installed" };
    } catch (error) {
      if (error instanceof LinkFailure) {
        if (error.code === "DESKTOP_LINK_SESSION_EXPIRED") this.expired = true;
        this.current = { enabled, phase: error.phase, ...(error.phase === "error" ? { code: error.code } : {}) };
      } else {
        // Never the error itself: a failed step's message could carry what the step handled.
        this.dependencies.log("Reconcile the server link", "DESKTOP_LINK_FAILED");
        this.current = { enabled, phase: "error", code: "DESKTOP_LINK_INSTALL_FAILED" };
      }
    }
    return { ...this.current };
  }

  /**
   * No server session. Turning the setting off still removes the service now (the server is told
   * at the next sign-in). With the setting on nothing is touched and nothing is called: an installed
   * link keeps this computer reachable, which is what the status line says.
   */
  private async applySignedOut(agent: EmbeddedAgent | undefined, enabled: boolean): Promise<ServerLinkStatus> {
    const known = agent ? await this.readRecord(agent) : undefined;
    if (!enabled) {
      await this.remove(agent, "remember");
      const pending = agent ? (await this.readRecord(agent))?.revokePending === true : false;
      this.current = { enabled, phase: "off", ...(pending ? { serverNotTold: true } : {}) };
      return { ...this.current };
    }
    let reachable = false;
    if (agent && known && !known.revokePending && await this.hasConfig(agent)) reachable = (await this.readStatus(agent).catch(() => undefined))?.installed === true;
    this.current = { enabled, phase: reachable ? "reachable" : "signed-out", ...(known?.revokePending ? { serverNotTold: true } : {}) };
    return { ...this.current };
  }

  /**
   * Keeps the existing link when it is for this target and its service is installed: a mint
   * revokes the previous token, so minting on every start would churn tokens for nothing. A link
   * whose token the server revoked removes its own service, so "not installed" is what asks for a
   * new one. After an app update the bundled agent changed and the link's copy is replaced in place.
   */
  private async keep(agent: EmbeddedAgent, target: ServerLinkTarget): Promise<boolean> {
    const known = await this.readRecord(agent);
    if (!known) return false;
    if (!sameTarget(known, target)) {
      // A different server, account or workspace signed in: the old link is not this one. It is removed
      // before a new one is made.
      await this.leave(agent, known, target);
      return false;
    }
    if (!await this.hasConfig(agent)) return false;
    const state = await this.readStatus(agent);
    if (!state.installed) return false;
    if (!await this.binaryCurrent(agent)) await this.install(agent);
    return true;
  }

  /** The link of another workspace or account: the server is told when this session can, and it is forgotten otherwise. */
  private async leave(agent: EmbeddedAgent, known: LinkRecord, now: ServerLinkAccount): Promise<void> {
    await this.remove(agent, canTell(known, now) ? "tell" : "forget");
  }

  private async create(agent: EmbeddedAgent, target: ServerLinkTarget): Promise<void> {
    const sessionRoot = await this.sessionRoot(agent);
    let response: Response;
    try { response = await this.dependencies.request("POST", "/desktop/link", { deviceId: target.deviceId, key: target.key }); }
    catch { throw new LinkFailure("DESKTOP_LINK_SERVER_UNREACHABLE"); }
    if (!response.ok) {
      const code = await errorCode(response);
      if (response.status === 401) throw new LinkFailure("DESKTOP_LINK_SESSION_EXPIRED");
      if (response.status === 403 && code === "DESKTOP_LINK_BLOCKED") { await this.remove(agent, "forget"); throw new LinkFailure("DESKTOP_LINK_REFUSED", "blocked"); }
      if (response.status === 404) throw new LinkFailure(code === "HOST_NOT_FOUND" ? "DESKTOP_LINK_REFUSED" : "DESKTOP_LINK_UNSUPPORTED");
      if (response.status >= 500) throw new LinkFailure("DESKTOP_LINK_SERVER_UNREACHABLE");
      throw new LinkFailure("DESKTOP_LINK_REFUSED");
    }
    let answer: z.infer<typeof minted>;
    try { answer = minted.parse(await response.json()); }
    // A parse error can quote the body, which holds the token: throw a code, never the error.
    catch { throw new LinkFailure("DESKTOP_LINK_REFUSED"); }
    if (answer.hostId !== target.hostId) throw new LinkFailure("DESKTOP_LINK_REFUSED");
    const config = { server: target.serverUrl, token: answer.token, sessionRoot, role: "link", logLevel: "warn" };
    await this.dependencies.writeFile(linkConfigPath(agent), `${JSON.stringify(config)}\n`, 0o600);
    await this.dependencies.writeFile(join(agent.directory, RECORD), `${JSON.stringify(target)}\n`, 0o600);
    await this.install(agent);
  }

  /** `link install`, with the environment the embedded agent runs in: its service carries PATH, SHELL and the locale from it. */
  private async install(agent: EmbeddedAgent): Promise<void> {
    const result = await this.dependencies.run(agent.executable, ["link", "install", "--config", linkConfigPath(agent), "--name", linkInstanceName(linkConfigPath(agent))], agent.environment);
    if (result.code !== 0) {
      this.dependencies.log("Install the server link", "DESKTOP_LINK_INSTALL_FAILED", { exitCode: result.code });
      throw new LinkFailure("DESKTOP_LINK_INSTALL_FAILED");
    }
  }

  /** The engine root the embedded agent uses, asked of the agent itself (it depends on PDMUX_STATE_DIR). */
  private async sessionRoot(agent: EmbeddedAgent): Promise<string> {
    const result = await this.dependencies.run(agent.executable, ["session", "root", "--config", agent.configPath], { ...agent.environment, PDMUX_STATE_DIR: agent.stateDirectory });
    const root = result.stdout.trim();
    if (result.code !== 0 || !root) throw new LinkFailure("DESKTOP_LINK_LOCAL_AGENT");
    return root;
  }

  private async readStatus(agent: EmbeddedAgent): Promise<z.infer<typeof linkStatus>> {
    const result = await this.dependencies.run(agent.executable, ["link", "status", "--config", linkConfigPath(agent), "--name", linkInstanceName(linkConfigPath(agent)), "--json"], agent.environment);
    const parsed = result.code === 0 ? linkStatus.safeParse((() => { try { return JSON.parse(result.stdout.trim()) as unknown; } catch { return null; } })()) : undefined;
    if (!parsed?.success) throw new LinkFailure("DESKTOP_LINK_INSTALL_FAILED");
    return parsed.data;
  }

  private async waitConnected(agent: EmbeddedAgent): Promise<z.infer<typeof linkStatus>> {
    let state = await this.readStatus(agent);
    for (let waited = 0; state.installed && !state.connected && waited < CONNECT_WAIT_MS; waited += POLL_MS) {
      await this.dependencies.sleep(POLL_MS);
      state = await this.readStatus(agent);
    }
    return state;
  }

  private async binaryCurrent(agent: EmbeddedAgent): Promise<boolean> {
    try {
      const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
      return digest(await this.dependencies.readFile(linkBinary(agent, this.dependencies.platform))) === digest(await this.dependencies.readFile(agent.executable));
    } catch { return false; }
  }

  private async hasConfig(agent: EmbeddedAgent): Promise<boolean> {
    try { await this.dependencies.readFile(linkConfigPath(agent)); return true; } catch { return false; }
  }

  private async readRecord(agent: EmbeddedAgent): Promise<LinkRecord | undefined> {
    try { return record.parse(JSON.parse((await this.dependencies.readFile(join(agent.directory, RECORD))).toString("utf8"))); }
    catch { return undefined; }
  }

  /**
   * `link remove` and the link's config, then what `how` says about the server. Returns false when
   * the server still lists the link (it could not be told, or will be told later). Idempotent.
   */
  private async remove(agent: EmbeddedAgent | undefined, how: Removal): Promise<boolean> {
    if (!agent) return true;
    const known = await this.readRecord(agent);
    const config = await this.hasConfig(agent);
    if (!known && !config) return true;
    if (config || !known?.revokePending) {
      const result = await this.dependencies.run(agent.executable, ["link", "remove", "--config", linkConfigPath(agent), "--name", linkInstanceName(linkConfigPath(agent))], agent.environment);
      if (result.code !== 0) {
        this.dependencies.log("Remove the server link", "DESKTOP_LINK_REMOVE_FAILED", { exitCode: result.code });
        throw new LinkFailure("DESKTOP_LINK_INSTALL_FAILED");
      }
      await this.dependencies.remove(linkConfigPath(agent));
    }
    const recordPath = join(agent.directory, RECORD);
    if (!known || how === "forget") { await this.dependencies.remove(recordPath); return true; }
    if (how === "tell") {
      let told = false;
      try {
        const response = await this.dependencies.request("DELETE", "/desktop/link", { deviceId: known.deviceId, key: known.key });
        told = response.ok || response.status === 404;
      } catch { told = false; }
      if (told) { await this.dependencies.remove(recordPath); return true; }
    }
    await this.dependencies.writeFile(recordPath, `${JSON.stringify({ ...known, revokePending: true })}\n`, 0o600);
    return false;
  }
}

const execFileResult = (executable: string, args: readonly string[], environment: NodeJS.ProcessEnv): Promise<RunResult> =>
  new Promise(resolve => {
    execFile(executable, [...args], { env: environment, timeout: 90_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

async function atomicWrite(path: string, data: string, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, data, { mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

/** The file system and process runner of this machine. */
export const systemLinkDependencies: Pick<ServerLinkDependencies, "run" | "readFile" | "writeFile" | "remove" | "log" | "sleep" | "platform"> = {
  run: execFileResult,
  readFile: path => readFile(path),
  writeFile: atomicWrite,
  remove: path => rm(path, { force: true }),
  log: logError,
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  platform: process.platform,
};
