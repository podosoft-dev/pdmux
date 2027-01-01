import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StackManager,
  type RuntimeLayout,
  type RuntimeProcess,
  type SpawnRuntimeOptions,
} from "./stack-manager.js";

class FakeProcess implements RuntimeProcess {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  onKill?: (signal: NodeJS.Signals) => void;
  private readonly listeners: Array<(code: number | null) => void> = [];

  constructor(
    readonly name: string,
    private readonly killed: string[],
    autoExit: number | null | undefined,
  ) {
    if (autoExit !== undefined) queueMicrotask(() => this.exit(autoExit));
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed.push(this.name);
    if (this.onKill) this.onKill(signal);
    else this.exit(0);
    return true;
  }

  once(_event: "exit", listener: (code: number | null) => void): this {
    if (this.exitCode !== null) queueMicrotask(() => listener(this.exitCode));
    else this.listeners.push(listener);
    return this;
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    for (const listener of this.listeners.splice(0)) listener(code);
  }
}

let root: string | undefined;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

describe("[TC-PDDESKTOP-005] embedded stack lifecycle", () => {
  it("[TC-PDDESKTOP-021] migrates first, hides runtime consoles, and stops in reverse order", async () => {
    root = await mkdtemp(join(tmpdir(), "pdmux-stack-"));
    const layout: RuntimeLayout = {
      bunExecutable: "/runtime/bun",
      apiEntry: "/resources/api/main.js",
      migrateEntry: "/resources/api/desktop-migrate.js",
      webEntry: "/resources/web/index.js",
      dataDirectory: root,
      filesDirectory: join(root, "files"),
      databasePath: join(root, "pdmux.sqlite"),
      secretPath: join(root, "auth.secret"),
      agentReleaseDirectory: "/resources/web/client/agent",
    };
    const calls: Array<{ entry: string; args: readonly string[]; options: SpawnRuntimeOptions }> = [];
    const killed: string[] = [];
    const ports = [51002, 51003, 51001];
    const manager = new StackManager(layout, {
      allocatePort: () => Promise.resolve(ports.shift() ?? 0),
      waitForUrl: () => Promise.resolve(),
      startGateway: async (api, web, port) => {
        expect(api).toBe("http://127.0.0.1:51002");
        expect(web).toBe("http://127.0.0.1:51003");
        return { url: `http://127.0.0.1:${port}`, close: async () => { killed.push("gateway"); } };
      },
      spawn: (_command, args, options) => {
        const entry = args[args.length - 1] ?? "";
        calls.push({ entry, args, options });
        return new FakeProcess(entry, killed, entry.endsWith("migrate.js") ? 0 : undefined);
      },
    });

    await expect(manager.start()).resolves.toEqual({
      apiUrl: "http://127.0.0.1:51002",
      webUrl: "http://127.0.0.1:51001",
    });
    expect(calls.map((call) => call.entry)).toEqual([
      layout.migrateEntry,
      layout.apiEntry,
      layout.webEntry,
    ]);
    for (const call of calls) expect(call.options.windowsHide).toBe(true);
    for (const call of calls) expect(call.args).toEqual(["--no-install", call.entry]);
    expect(calls[1]?.options.env.HOST).toBe("127.0.0.1");
    expect(calls[1]?.options.env).toMatchObject({
      DATABASE_PROVIDER: "sqlite",
      CACHE_PROVIDER: "memory",
      OBJECT_STORAGE_PROVIDER: "local",
      EVENTS_PROVIDER: "memory",
      JOBS_PROVIDER: "local",
    });
    expect(calls[2]?.options.env.BACKEND_INTERNAL_URL).toBe("http://127.0.0.1:51002");
    expect(calls[2]?.options.env.PROTOCOL_HEADER).toBe("x-forwarded-proto");
    expect(calls[2]?.options.env.HOST_HEADER).toBe("x-forwarded-host");
    // Unset, Bun closes a silent request after 10 seconds: a transfer commit or an
    // MCP call before its first keep-alive.
    expect(calls[2]?.options.env.CONNECTION_IDLE_TIMEOUT).toBe("0");
    expect(calls[2]?.options.env.SHUTDOWN_TIMEOUT).toBe("0");
    expect(calls[1]?.options.env.SHUTDOWN_TIMEOUT).toBe(process.env.SHUTDOWN_TIMEOUT);
    expect(calls[1]?.options.env.CORS_ORIGIN).toBe("http://127.0.0.1:51001");
    if (process.platform !== "win32") {
      expect((await stat(layout.secretPath)).mode & 0o777).toBe(0o600);
    }

    await manager.stop();
    expect(killed).toEqual(["gateway", layout.webEntry, layout.apiEntry]);
  });
});

async function runningStack(): Promise<{ manager: StackManager; children: FakeProcess[]; killed: string[] }> {
  root = await mkdtemp(join(tmpdir(), "pdmux-stack-quit-"));
  const children: FakeProcess[] = [];
  const killed: string[] = [];
  const manager = new StackManager({
    bunExecutable: "/runtime/bun", apiEntry: "/api/main.js", migrateEntry: "/api/migrate.js",
    webEntry: "/web/index.js", dataDirectory: root, filesDirectory: join(root, "files"),
    databasePath: join(root, "pdmux.sqlite"), secretPath: join(root, "auth.secret"),
    agentReleaseDirectory: "/agent",
  }, {
    allocatePort: async () => 0,
    waitForUrl: async () => undefined,
    startGateway: async () => ({ url: "http://127.0.0.1", close: async () => { killed.push("gateway"); } }),
    spawn: (_command, args) => {
      const entry = args.at(-1)!;
      const child = new FakeProcess(entry, killed, entry.endsWith("migrate.js") ? 0 : undefined);
      if (!entry.endsWith("migrate.js")) children.push(child);
      return child;
    },
  });
  await manager.start();
  return { manager, children, killed };
}

describe("[TC-PDDESKTOP-005] prompt and complete shutdown", () => {
  it("signals both services without serial waits and joins repeated stop requests", async () => {
    const { manager, children, killed } = await runningStack();
    for (const child of children) child.onKill = () => undefined;
    let completed = false;
    const first = manager.stop().then(() => { completed = true; });
    const repeated = manager.stop().then(() => { completed = true; });
    await new Promise(resolve => setImmediate(resolve));
    try {
      expect(killed).toEqual(["gateway", "/web/index.js", "/api/main.js"]);
      expect(completed).toBe(false);
      children[0]!.exit(0);
      await new Promise(resolve => setImmediate(resolve));
      expect(completed).toBe(false);
    } finally {
      for (const child of children) child.exit(0);
      await Promise.all([first, repeated]);
    }
    expect(completed).toBe(true);
  });

  it("does not wait for an exit event already delivered after signal termination", async () => {
    const { manager, children, killed } = await runningStack();
    children[1]!.exit(null, "SIGTERM");
    await manager.stop();
    expect(killed).toEqual(["gateway", "/api/main.js"]);
  }, 1_000);

  it("clears escalation after normal exit and awaits actual exit after force", async () => {
    const { manager, children, killed } = await runningStack();
    let forced!: () => void;
    const escalated = new Promise<void>(resolve => { forced = resolve; });
    children[1]!.onKill = signal => { if (signal === "SIGKILL") forced(); };
    let completed = false;
    const stopped = manager.stop().then(() => { completed = true; });
    await escalated;
    try {
      expect(killed.filter(name => name === "/api/main.js")).toHaveLength(1);
      expect(killed.filter(name => name === "/web/index.js")).toHaveLength(2);
      expect(completed).toBe(false);
    } finally {
      children[1]!.exit(null, "SIGKILL");
      await stopped;
    }
    expect(completed).toBe(true);
  }, 10_000);
});

/** A stack whose schema step and health checks end when the test says so; `live` are the processes left. */
async function heldStack() {
  root = await mkdtemp(join(tmpdir(), "pdmux-stack-restart-"));
  const live = new Set<FakeProcess>();
  const migrations: FakeProcess[] = [];
  const unexpected: string[] = [];
  const held = { migration: false, health: undefined as Promise<void> | undefined, gateway: undefined as Promise<void> | undefined };
  let gateways = 0;
  const manager = new StackManager({
    bunExecutable: "/runtime/bun", apiEntry: "/api/main.js", migrateEntry: "/api/migrate.js",
    webEntry: "/web/index.js", dataDirectory: root, filesDirectory: join(root, "files"),
    databasePath: join(root, "pdmux.sqlite"), secretPath: join(root, "auth.secret"),
    agentReleaseDirectory: "/agent",
  }, {
    allocatePort: async () => 0,
    waitForUrl: async () => held.health,
    startGateway: async () => { gateways += 1; await held.gateway; return { url: "http://127.0.0.1", close: async () => { gateways -= 1; } }; },
    spawn: (_command, args) => {
      const entry = args.at(-1)!;
      const child = new FakeProcess(entry, [], entry.endsWith("migrate.js") && !held.migration ? 0 : undefined);
      if (entry.endsWith("migrate.js")) migrations.push(child);
      live.add(child);
      child.once("exit", () => live.delete(child));
      return child;
    },
  }, (name, end) => unexpected.push(`${name} ${end}`));
  const names = (): string[] => [...live].map((child) => child.name).sort();
  const until = async (done: () => boolean): Promise<void> => { while (!done()) await Bun.sleep(1); };
  return { manager, migrations, held, live, unexpected, names, until, gateways: () => gateways };
}
const PAIR = ["/api/main.js", "/web/index.js"];
const outcome = (work: Promise<unknown>): Promise<string> => work.then(() => "started", () => "refused");

describe("[TC-PDDESKTOP-090] a restart leaves one pair of processes, and a stop leaves none", () => {
  it("when the app quits while the restart runs the schema step", async () => {
    const { manager, migrations, held, names, until } = await heldStack();
    await manager.start();
    held.migration = true;
    const restarted = outcome(manager.restart());
    await until(() => migrations.length === 2);
    await manager.stop();
    expect(names()).toEqual([]);
    expect(await restarted).toBe("refused");
    await Bun.sleep(5);
    expect(names()).toEqual([]);
  }, 2_000);

  it("when it quits while the restart is still ending the old pair", async () => {
    const { manager, names, live } = await heldStack();
    await manager.start();
    const old = [...live];
    for (const child of old) child.onKill = () => undefined;
    const restarted = outcome(manager.restart());
    const quit = manager.stop();
    for (const child of old) child.exit(0);
    await quit;
    expect(await restarted).toBe("refused");
    await Bun.sleep(5);
    expect(names()).toEqual([]);
  }, 2_000);

  it("when it quits while the new pair is not ready yet, without waiting for its health", async () => {
    const { manager, held, names, until, gateways, unexpected } = await heldStack();
    held.health = new Promise(() => undefined);
    const started = outcome(manager.start());
    await until(() => names().length === 2 && gateways() === 1);
    await manager.stop();
    expect(await started).toBe("refused");
    expect([names(), gateways(), unexpected]).toEqual([[], 0, []]);
  }, 2_000);

  it("when the local agent starts the stack during a restart", async () => {
    const { manager, migrations, held, names, until } = await heldStack();
    await manager.start();
    held.migration = true;
    const restarted = manager.restart();
    await until(() => migrations.length === 2);
    const joined = manager.start();
    await Bun.sleep(5);
    for (const migration of migrations) if (migration.exitCode === null) migration.exit(0);
    expect(await joined).toBe(await restarted);
    expect([names(), migrations.length]).toEqual([PAIR, 2]);
    await manager.stop();
    expect(names()).toEqual([]);
  }, 2_000);

  it("when two restarts overlap, or a start comes while the old pair ends", async () => {
    const { manager, names } = await heldStack();
    await manager.start();
    expect(await Promise.all([outcome(manager.restart()), outcome(manager.restart())])).toEqual(["refused", "started"]);
    expect(names()).toEqual(PAIR);
    const stopped = manager.stop();
    await Promise.all([stopped, manager.start()]);
    expect(names()).toEqual(PAIR);
  }, 2_000);

  it("when a start comes while the old pair or a stopped start is not over: it waits", async () => {
    const { manager, held, live, names, until, migrations, gateways } = await heldStack();
    await manager.start();
    const old = [...live];
    for (const child of old) child.onKill = () => undefined;
    const ended = manager.stop();
    let open = (): void => undefined;
    held.gateway = new Promise((resolve) => { open = resolve; });
    const second = outcome(manager.start());
    await Bun.sleep(5);
    expect(migrations).toHaveLength(1);
    for (const child of old) child.exit(0);
    await ended;
    await until(() => gateways() === 1 && names().length === 2);
    await manager.stop();
    held.gateway = undefined;
    const third = manager.start();
    await Bun.sleep(5);
    expect(migrations).toHaveLength(2);
    open();
    expect(await second).toBe("refused");
    await third;
    expect([names(), gateways()]).toEqual([PAIR, 1]);
  }, 2_000);

  it("[TC-PDDESKTOP-096] while the person is asked about it, only the restart they choose starts it", async () => {
    const { manager, migrations, names } = await heldStack();
    await manager.start();
    await manager.halt();
    expect(await outcome(manager.start())).toBe("refused");
    expect([names(), migrations.length]).toEqual([[], 1]);
    await manager.restart();
    expect(names()).toEqual(PAIR);
    await manager.stop();
    expect(await outcome(manager.start())).toBe("started");
  }, 2_000);

  it("and after the app quit, nobody starts it again", async () => {
    const { manager, names } = await heldStack();
    await manager.start();
    await manager.close();
    expect(await outcome(manager.start())).toBe("refused");
    expect(names()).toEqual([]);
  });

  it("fails a start at once when a process ends before it is ready, and reports that end only once", async () => {
    const { manager, held, live, names, until, unexpected } = await heldStack();
    held.health = new Promise(() => undefined);
    const started = outcome(manager.start());
    await until(() => live.size === 2);
    [...live][0]!.exit(1);
    expect(await started).toBe("refused");
    expect([names(), unexpected]).toEqual([[], []]);
    held.health = undefined;
    await manager.start();
    [...live][0]!.exit(1);
    expect(unexpected).toEqual(["api exited with code 1"]);
  }, 2_000);

  it("[TC-PDDESKTOP-096] says how a process ended: its code, or the signal that ended it", async () => {
    const { manager, live, unexpected } = await heldStack();
    await manager.start();
    const [api, web] = [...live];
    web!.exit(null, "SIGKILL");
    api!.exit(9);
    expect(unexpected).toEqual(["web ended by SIGKILL", "api exited with code 9"]);
  });
});
