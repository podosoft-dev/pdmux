import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { startDesktopGateway, type DesktopGateway } from "./gateway.js";

export interface RuntimeLayout {
  bunExecutable: string;
  apiEntry: string;
  migrateEntry: string;
  webEntry: string;
  dataDirectory: string;
  filesDirectory: string;
  databasePath: string;
  secretPath: string;
  agentReleaseDirectory: string;
}

export interface RuntimeProcess {
  readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  readonly stdin?: { end(data: string): void } | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "exit", listener: (code: number | null) => void): this;
}

export interface SpawnRuntimeOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: "inherit" | ["pipe", "inherit", "inherit"];
  /** Runtime recovery must not create a visible console on Windows. */
  windowsHide: true;
}

export type SpawnRuntime = (
  command: string,
  args: readonly string[],
  options: SpawnRuntimeOptions,
) => RuntimeProcess;

export interface StackDependencies {
  spawn: SpawnRuntime;
  allocatePort: () => Promise<number>;
  waitForUrl: (url: string) => Promise<void>;
  startGateway: typeof startDesktopGateway;
}

export interface StackAddresses {
  apiUrl: string;
  webUrl: string;
}

const defaultDependencies: StackDependencies = {
  spawn: (command, args, options) => spawn(command, [...args], options),
  allocatePort: () => reserveLoopbackPort(),
  waitForUrl: (url) => waitForHealthyUrl(url),
  startGateway: startDesktopGateway,
};

export async function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Cannot allocate a loopback port"));
        return;
      }
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

export async function waitForHealthyUrl(url: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
      lastError = new Error(`Health check returned ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Desktop runtime did not become ready: ${String(lastError)}`);
}

async function persistentSecret(path: string): Promise<string> {
  try {
    const existing = (await readFile(path, "utf8")).trim();
    if (existing.length < 32) throw new Error("Desktop authentication secret is invalid");
    return existing;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const value = randomBytes(32).toString("base64url");
  await writeFile(path, `${value}\n`, { flag: "wx", mode: 0o600 });
  await chmod(path, 0o600);
  return value;
}

function exited(child: RuntimeProcess): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode) return Promise.resolve(child.exitCode);
  return new Promise((resolve) => child.once("exit", resolve));
}

interface NamedProcess {
  name: "api" | "web";
  process: RuntimeProcess;
}

function stoppedError(): Error { return new Error("Desktop runtime was stopped while it was starting"); }

/** `work`, or a rejection as soon as `signal` aborts: a start that was stopped does not wait out a health check. */
function unlessStopped<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(stoppedError());
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export class StackManager {
  private readonly dependencies: StackDependencies;
  private children: NamedProcess[] = [];
  /** The schema step of a start under way: a process of ours like the other two. */
  private migration?: RuntimeProcess;
  /** Ends the start under way, and tells an exit we asked for from one we did not. */
  private run = new AbortController();
  private startTask?: Promise<StackAddresses>;
  /** The last start, also one that was stopped: the next one begins when it is over. */
  private lastStart: Promise<unknown> = Promise.resolve();
  /** Moves with every `stop()`: a restart goes on only after its own. */
  private stops = 0;
  private stopTask?: Promise<void>;
  private closed = false;
  private halted = false;
  private addresses?: StackAddresses;
  private gateway?: DesktopGateway;
  private capability = "";
  private localCookie = "";

  async localRequest(path: string, init: RequestInit = {}): Promise<Response> {
    if (!this.addresses || !path.startsWith("/") || path.startsWith("//")) throw new Error("Local runtime required");
    const headers = new Headers(init.headers); headers.set("cookie", this.localCookie);
    return fetch(`${this.addresses.apiUrl}${path}`, { ...init, headers, redirect: "error" });
  }

  constructor(
    private readonly layout: RuntimeLayout,
    dependencies: Partial<StackDependencies> = {},
    private readonly onUnexpectedExit: (name: "api" | "web", end: string) => void = () => undefined,
  ) {
    this.dependencies = { ...defaultDependencies, ...dependencies };
  }

  /**
   * Every caller gets the same runtime: one that comes while another start is under way joins it (the local
   * agent starts the stack too), and one that comes during a stop starts after it.
   *
   * ⚠ A SECOND START BESIDE THE FIRST LEFT TWO PAIRS OF PROCESSES, of which only one could be stopped.
   */
  start(): Promise<StackAddresses> {
    if (this.addresses) return Promise.resolve(this.addresses);
    if (this.startTask) return this.startTask;
    if (this.closed || this.halted) return Promise.reject(stoppedError());
    const run = this.run = new AbortController();
    const before = Promise.allSettled([this.stopTask, this.lastStart]);
    const task: Promise<StackAddresses> = (async () => {
      await before;
      return this.launch(run.signal);
    })().finally(() => { if (this.startTask === task) this.startTask = undefined; });
    this.startTask = task;
    this.lastStart = task.catch(() => undefined);
    return task;
  }

  /** ⚠ `run` IS LOOKED AT RIGHT BEFORE EVERY SPAWN, with no wait in between: `stop()` ends only what it can see. */
  private async launch(run: AbortSignal): Promise<StackAddresses> {
    const goOn = (): void => { if (run.aborted) throw stoppedError(); };
    goOn();
    await Promise.all([
      mkdir(this.layout.dataDirectory, { recursive: true, mode: 0o700 }),
      mkdir(this.layout.filesDirectory, { recursive: true, mode: 0o700 }),
    ]);
    const secret = await persistentSecret(this.layout.secretPath);
    const [apiPort, webPort, gatewayPort] = await Promise.all([
      this.dependencies.allocatePort(),
      this.dependencies.allocatePort(),
      this.dependencies.allocatePort(),
    ]);
    const apiUrl = `http://127.0.0.1:${apiPort}`;
    const internalWebUrl = `http://127.0.0.1:${webPort}`;
    const webUrl = `http://127.0.0.1:${gatewayPort}`;
    const common: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: "production",
      DATABASE_PROVIDER: "sqlite",
      CACHE_PROVIDER: "memory",
      OBJECT_STORAGE_PROVIDER: "local",
      EVENTS_PROVIDER: "memory",
      JOBS_PROVIDER: "local",
      DATABASE_URL: `sqlite://${this.layout.databasePath}`,
      LOCAL_STORAGE_PATH: this.layout.filesDirectory,
      FILE_TRANSFER_DIR: join(this.layout.dataDirectory, "file-transfers"),
      BODY_SIZE_LIMIT: "11M",
      AGENT_RELEASE_DIR: this.layout.agentReleaseDirectory,
      PDMUX_DESKTOP_AGENT_CACHE: join(this.layout.dataDirectory, "agent-cache"),
      BETTER_AUTH_SECRET: secret,
      BETTER_AUTH_URL: apiUrl,
      CORS_ORIGIN: webUrl,
      HOST: "127.0.0.1",
    };

    goOn();
    const migration = this.migration = this.dependencies.spawn(
      this.layout.bunExecutable,
      ["--no-install", this.layout.migrateEntry],
      { cwd: dirname(this.layout.apiEntry), env: common, stdio: "inherit", windowsHide: true },
    );
    const migrationCode = await exited(migration);
    goOn();
    this.migration = undefined;
    if (migrationCode !== 0) throw new Error(`Desktop database migration exited with code ${migrationCode}`);

    this.capability = randomBytes(32).toString("base64url");
    const api = this.dependencies.spawn(
      this.layout.bunExecutable,
      ["--no-install", this.layout.apiEntry],
      { cwd: dirname(this.layout.apiEntry), env: { ...common, PORT: String(apiPort), PDMUX_DESKTOP_RUNTIME: "1" }, stdio: ["pipe", "inherit", "inherit"], windowsHide: true },
    );
    api.stdin?.end(JSON.stringify({ capability: this.capability }));
    const web = this.dependencies.spawn(
      this.layout.bunExecutable,
      ["--no-install", this.layout.webEntry],
      {
        cwd: dirname(this.layout.webEntry),
        env: {
          ...common,
          PORT: String(webPort),
          PROTOCOL_HEADER: "x-forwarded-proto",
          HOST_HEADER: "x-forwarded-host",
          BACKEND_INTERNAL_URL: apiUrl,
          PDMUX_DESKTOP_RUNTIME: "1",
          // As in the web image: file transfers have no /api proxy deadline, so
          // the server may not close a silent request.
          CONNECTION_IDLE_TIMEOUT: "0",
          // The gateway is already closed and native downloads checkpointed.
          // Do not drain desktop event streams using the server's 30-second grace.
          SHUTDOWN_TIMEOUT: "0",
        },
        stdio: "inherit",
        windowsHide: true,
      },
    );
    this.children = [{ name: "api", process: api }, { name: "web", process: web }];
    let ready = false;
    // An exit before the runtime is ready is this start's failure, and not also an unexpected exit:
    // both at once made two restarts of one runtime.
    const died = new Promise<never>((_resolve, reject) => {
      for (const child of this.children) {
        child.process.once("exit", (code) => {
          if (run.aborted) return;
          if (ready) this.onUnexpectedExit(child.name, child.process.signalCode ? `ended by ${child.process.signalCode}` : `exited with code ${code}`);
          else reject(new Error(`Desktop runtime ${child.name} exited with code ${code} while it was starting`));
        });
      }
    });
    died.catch(() => undefined);
    try {
      const gateway = await this.dependencies.startGateway(apiUrl, internalWebUrl, gatewayPort);
      if (run.aborted) { await gateway.close(); throw stoppedError(); }
      this.gateway = gateway;
      const healthy = (async () => {
        await this.dependencies.waitForUrl(`${apiUrl}/health/ready`);
        // The local session is created after startup; probe an asset that needs no session.
        await this.dependencies.waitForUrl(`${webUrl}/favicon.svg`);
      })();
      await unlessStopped(run, Promise.race([healthy, died]));
    } catch (error) {
      // Stopped: whoever stopped it ends the processes.
      if (!run.aborted) await this.stop();
      throw error;
    }
    goOn();
    ready = true;
    this.addresses = { apiUrl, webUrl };
    return this.addresses;
  }

  async profiles(): Promise<Array<{ id: string; name: string; email: string }>> {
    const response = await this.bootstrap("profiles", {});
    return response.json() as Promise<Array<{ id: string; name: string; email: string }>>;
  }

  async localSession(profileId?: string): Promise<Response> {
    const response = await this.bootstrap("session", profileId ? { profileId } : {});
    this.localCookie = response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    return response;
  }

  async control(action: "attach" | "connect" | "disconnect" | "pause" | "saved-session" | "signed-out" | "link-target", data: { url?: string; cookie?: string; hostId?: string } = {}): Promise<unknown> {
    if (!this.addresses) throw new Error("Desktop runtime is not running");
    const response = await fetch(`${this.addresses.apiUrl}/desktop/local/control`, {
      method: "POST", headers: { "content-type": "application/json", "x-pdmux-desktop-capability": this.capability, cookie: this.localCookie },
      body: JSON.stringify({ action, ...data }),
    });
    if (!response.ok) throw Object.assign(new Error(`Desktop connection failed (${response.status})`), { code: "DESKTOP_CONNECTION_FAILED", status: response.status });
    return response.json();
  }

  private async bootstrap(endpoint: string, body: object): Promise<Response> {
    if (!this.addresses) throw new Error("Desktop runtime is not running");
    const response = await fetch(`${this.addresses.apiUrl}/api/auth/desktop-local/${endpoint}`, {
      method: "POST", headers: { "content-type": "application/json", "x-pdmux-desktop-capability": this.capability },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Local profile bootstrap failed (${response.status})`);
    return response;
  }

  async restart(): Promise<StackAddresses> {
    this.halted = false;
    const stopped = this.stop();
    const own = this.stops;
    await stopped;
    // The app quit meanwhile, or another restart took over: this one may not start anything.
    if (own !== this.stops) throw stoppedError();
    return this.start();
  }

  /**
   * As `stop`, and only `restart` starts it again: the person is being asked about it, and the local agent, which
   * starts the stack too, would bring a runtime up behind the question that nobody follows.
   */
  halt(): Promise<void> {
    this.halted = true;
    return this.stop();
  }

  /** The app quits: as `stop`, and nobody starts it again (the local agent's own start may still be running). */
  close(): Promise<void> {
    this.closed = true;
    return this.stop();
  }

  /** Ends the runtime, and a start that is under way at any point of it. */
  stop(): Promise<void> {
    this.stops += 1;
    this.run.abort();
    this.startTask = undefined;
    if (this.stopTask) return this.stopTask;
    const children = [...this.children].reverse().map(child => child.process);
    if (this.migration) children.push(this.migration);
    const gateway = this.gateway;
    this.children = [];
    this.migration = undefined;
    this.gateway = undefined;
    this.addresses = undefined;
    this.stopTask = (async () => {
      try {
        await gateway?.close();
      } finally {
        // Both services can drain independently once the gateway stops ingress.
        const results = await Promise.allSettled(children.map(child => this.terminate(child)));
        const failure = results.find(result => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
      }
    })().finally(() => { this.stopTask = undefined; });
    return this.stopTask;
  }

  private async terminate(child: RuntimeProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode) return;
    await new Promise<void>((resolve) => {
      // Listen before signalling, and wait for the actual exit even after force.
      const deadline = setTimeout(() => child.kill("SIGKILL"), 3_000);
      child.once("exit", () => { clearTimeout(deadline); resolve(); });
      child.kill("SIGTERM");
    });
  }
}
