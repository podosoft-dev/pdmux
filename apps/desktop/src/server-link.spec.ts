import { expect, it } from "bun:test";
import { linkConfigPath, linkInstanceName, ServerLink, type EmbeddedAgent, type ServerLinkAccount, type ServerLinkDependencies, type ServerLinkTarget } from "./server-link.js";

const TOKEN = "pdmxl_known-fake-link-token-7f3a";
const target: ServerLinkTarget = { serverUrl: "https://server.example.test", accountKey: "account-a", userId: "user-1", deviceId: "8e8ad960-f364-4ee6-a13d-c4ec06d696f7", key: "host:8e8ad960-f364-4ee6-a13d-c4ec06d696f7:local-host", hostId: "server-row" };

interface Machine {
  files: Map<string, { data: string; mode: number }>;
  services: Map<string, { connected: boolean }>;
}

/** A fake computer and server: the agent CLI, the file system and the link routes, all in memory. */
function fixture(options: { profile?: string; machine?: Machine } = {}) {
  const directory = `/profiles/${options.profile ?? "one"}/local-agent/abc`;
  const machine: Machine = options.machine ?? { files: new Map(), services: new Map() };
  machine.files.set(`${directory}/pdmux-agent`, { data: "agent v1", mode: 0o700 });
  const agent: EmbeddedAgent = { directory, configPath: `${directory}/agent.json`, stateDirectory: `${directory}/state`, executable: `${directory}/pdmux-agent`, environment: { PATH: "/usr/bin", SHELL: "/bin/zsh", LANG: "ko_KR.UTF-8" } };
  const runs: Array<{ args: readonly string[]; environment: NodeJS.ProcessEnv }> = [];
  const requests: Array<{ method: string; path: string; body: object }> = [];
  const logs: string[] = [];
  const state = { signedIn: true, target: target as ServerLinkTarget | undefined, account: undefined as ServerLinkAccount | undefined, answer: "ok" as "ok" | "401" | "blocked" | "unreachable" | "404", deleteFails: false, mints: 0, agentReady: true };
  const config = linkConfigPath(agent);
  const dependencies: ServerLinkDependencies = {
    platform: "linux",
    sleep: async () => undefined,
    log: (action, error, context = {}) => { logs.push(JSON.stringify({ action, error: error instanceof Error ? error.message : String(error), ...context })); },
    readFile: async path => { const file = machine.files.get(path); if (!file) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" }); return Buffer.from(file.data); },
    writeFile: async (path, data, mode) => { machine.files.set(path, { data, mode }); },
    remove: async path => { machine.files.delete(path); },
    settingFile: () => `${directory}/link-setting.json`,
    agent: () => state.agentReady ? agent : undefined,
    signedIn: () => state.signedIn,
    target: async () => state.target,
    account: async () => state.account ?? (state.target),
    request: async (method, path, body) => {
      requests.push({ method, path, body });
      if (state.answer === "unreachable" || (method === "DELETE" && state.deleteFails)) throw new TypeError("fetch failed");
      if (method === "DELETE") return new Response(null, { status: 204 });
      if (state.answer === "401") return Response.json({ success: false, error: { code: "UNAUTHORIZED" } }, { status: 401 });
      if (state.answer === "blocked") return Response.json({ success: false, error: { code: "DESKTOP_LINK_BLOCKED" } }, { status: 403 });
      if (state.answer === "404") return Response.json({ success: false, error: { code: "NOT_FOUND" } }, { status: 404 });
      state.mints += 1;
      return Response.json({ hostId: target.hostId, token: TOKEN });
    },
    run: async (_executable, args, environment) => {
      runs.push({ args, environment });
      if (args[0] === "session" && args[1] === "root") return { code: 0, stdout: `${environment.PDMUX_STATE_DIR}/sessions/root-1\n`, stderr: "" };
      const name = args[args.indexOf("--name") + 1] ?? "";
      if (args[1] === "install") {
        if (!machine.files.has(config)) return { code: 3, stdout: "", stderr: "Refusing to install the link" };
        machine.services.set(name, { connected: true });
        machine.files.set(`${directory}/pdmux-link-${name}`, { data: machine.files.get(`${directory}/pdmux-agent`)!.data, mode: 0o755 });
        return { code: 0, stdout: `{"installed":true,"running":true,"service":"pdmux-link-${name}.service"}\n`, stderr: "" };
      }
      if (args[1] === "remove") { machine.services.delete(name); machine.files.delete(`${directory}/pdmux-link-${name}`); return { code: 0, stdout: "{}\n", stderr: "" }; }
      if (args[1] === "status") {
        const service = machine.services.get(name);
        return { code: 0, stdout: `${JSON.stringify({ installed: Boolean(service), running: Boolean(service), connected: service?.connected ?? false })}\n`, stderr: "" };
      }
      return { code: 2, stdout: "", stderr: "unknown" };
    },
  };
  const link = new ServerLink(dependencies);
  const name = linkInstanceName(config);
  return { link, dependencies, agent, machine, runs, requests, logs, state, config, name, directory, posts: () => requests.filter(request => request.method === "POST").length };
}

/** The known token must appear nowhere but the link's 0600 config. */
function expectNoTokenOutside(f: ReturnType<typeof fixture>, ...extra: unknown[]): void {
  expect(JSON.stringify(f.runs)).not.toContain(TOKEN);
  expect(f.logs.join("\n")).not.toContain(TOKEN);
  for (const value of extra) expect(JSON.stringify(value) ?? "").not.toContain(TOKEN);
  for (const [path, file] of f.machine.files) if (path !== f.config) expect(file.data).not.toContain(TOKEN);
}

it("[TC-PDDESKTOP-043] links a signed-in computer: mints once, writes a 0600 link config and installs the service", async () => {
  const f = fixture();
  const status = await f.link.reconcile();
  expect(status).toEqual({ enabled: true, phase: "connected" });
  expect(f.requests).toEqual([{ method: "POST", path: "/desktop/link", body: { deviceId: target.deviceId, key: target.key } }]);
  const written = f.machine.files.get(f.config)!;
  expect(written.mode).toBe(0o600);
  expect(JSON.parse(written.data)).toMatchObject({ server: target.serverUrl, token: TOKEN, sessionRoot: `${f.agent.stateDirectory}/sessions/root-1`, role: "link" });
  // The engine root is asked of the agent with the embedded agent's own state directory.
  expect(f.runs[0]).toMatchObject({ args: ["session", "root", "--config", f.agent.configPath], environment: { PDMUX_STATE_DIR: f.agent.stateDirectory } });
  // `link install` runs with the embedded agent's environment, named per profile, token never in argv.
  const install = f.runs.find(run => run.args[1] === "install")!;
  expect(install.args).toEqual(["link", "install", "--config", f.config, "--name", f.name]);
  expect(install.environment).toMatchObject({ PATH: "/usr/bin", SHELL: "/bin/zsh", LANG: "ko_KR.UTF-8" });
  expect(f.name).toMatch(/^[a-z0-9][a-z0-9-]{0,15}$/);
  expectNoTokenOutside(f, status, await f.link.status());
});

it("[TC-PDDESKTOP-044] keeps an accepted link across app starts without minting again", async () => {
  const f = fixture();
  await f.link.reconcile();
  const again = new ServerLink(f.dependencies);
  expect(await again.reconcile()).toEqual({ enabled: true, phase: "connected" });
  expect(await again.reconcile()).toEqual({ enabled: true, phase: "connected" });
  expect(f.posts()).toBe(1);
  expect(f.runs.filter(run => run.args[1] === "install")).toHaveLength(1);
});

it("[TC-PDDESKTOP-045] refreshes the link's binary in place after an app update, without a new token", async () => {
  const f = fixture();
  await f.link.reconcile();
  f.machine.files.set(`${f.directory}/pdmux-agent`, { data: "agent v2", mode: 0o700 });
  expect((await new ServerLink(f.dependencies).reconcile()).phase).toBe("connected");
  expect(f.posts()).toBe(1);
  expect(f.runs.filter(run => run.args[1] === "install")).toHaveLength(2);
  expect(f.machine.files.get(`${f.directory}/pdmux-link-${f.name}`)?.data).toBe("agent v2");
});

it("[TC-PDDESKTOP-046] mints once for a link that removed itself, and again for another workspace", async () => {
  const f = fixture();
  await f.link.reconcile();
  f.machine.services.delete(f.name); // revoked: the link removed its own service, its config stays
  expect((await f.link.reconcile()).phase).toBe("connected");
  expect(f.posts()).toBe(2);
  expect((await f.link.reconcile()).phase).toBe("connected");
  expect(f.posts()).toBe(2);
  f.state.target = { ...target, accountKey: "account-b", hostId: "server-row" };
  expect((await f.link.reconcile()).phase).toBe("connected");
  expect(f.posts()).toBe(3);
  expect(f.runs.some(run => run.args[1] === "remove")).toBe(true);
});

it("[TC-PDDESKTOP-047] waits for the first sync before linking", async () => {
  const f = fixture();
  f.state.target = undefined;
  expect(await f.link.reconcile()).toEqual({ enabled: true, phase: "preparing" });
  expect(f.requests).toHaveLength(0);
});

it("[TC-PDDESKTOP-048] turning the setting off removes the service, tells the server and is remembered", async () => {
  const f = fixture();
  await f.link.reconcile();
  expect(await f.link.setEnabled(false)).toEqual({ enabled: false, phase: "off" });
  expect(f.machine.services.size).toBe(0);
  expect(f.machine.files.has(f.config)).toBe(false);
  expect(f.requests.at(-1)).toEqual({ method: "DELETE", path: "/desktop/link", body: { deviceId: target.deviceId, key: target.key } });
  const restarted = new ServerLink(f.dependencies);
  expect(await restarted.reconcile()).toEqual({ enabled: false, phase: "off" });
  expect(f.posts()).toBe(1);
  expect((await restarted.setEnabled(true)).phase).toBe("connected");
});

it("[TC-PDDESKTOP-049] a 401 from the server keeps the link here and stops asking until the next sign-in", async () => {
  const f = fixture();
  await f.link.reconcile();
  f.machine.services.delete(f.name);
  f.state.answer = "401";
  expect(await f.link.reconcile()).toEqual({ enabled: true, phase: "error", code: "DESKTOP_LINK_SESSION_EXPIRED" });
  expect(f.machine.files.has(f.config)).toBe(true);
  expect(f.requests.filter(request => request.method === "DELETE")).toHaveLength(0);
  const asked = f.requests.length;
  await f.link.reconcile();
  expect(f.requests).toHaveLength(asked);
});

it("[TC-PDDESKTOP-050] a blocked computer is settled: no service, a blocked status, no install", async () => {
  const f = fixture();
  await f.link.reconcile();
  f.machine.services.delete(f.name); // the server revoked it while blocking
  f.state.answer = "blocked";
  expect(await f.link.reconcile()).toEqual({ enabled: true, phase: "blocked" });
  expect(f.machine.services.size).toBe(0);
  expect(f.machine.files.has(f.config)).toBe(false);
  expect(f.runs.filter(run => run.args[1] === "install")).toHaveLength(1);
  f.state.answer = "ok";
  expect((await f.link.reconcile()).phase).toBe("connected");
});

it("[TC-PDDESKTOP-051] sign-out removes the service and says so when the server cannot be reached", async () => {
  const f = fixture();
  await f.link.reconcile();
  f.state.deleteFails = true;
  expect(await f.link.release()).toEqual({ enabled: true, phase: "signed-out", serverNotTold: true });
  expect(f.machine.services.size).toBe(0);
  expect(f.machine.files.has(f.config)).toBe(false);
  f.state.deleteFails = false;
  await f.link.reconcile();
  expect(await f.link.release()).toEqual({ enabled: true, phase: "signed-out" });
});

it("[TC-PDDESKTOP-052] two profiles never share a service", async () => {
  const machine: Machine = { files: new Map(), services: new Map() };
  const one = fixture({ profile: "one", machine });
  const two = fixture({ profile: "two", machine });
  await one.link.reconcile(); await two.link.reconcile();
  expect(one.name).not.toBe(two.name);
  expect(machine.services.size).toBe(2);
  await one.link.setEnabled(false);
  expect([...machine.services.keys()]).toEqual([two.name]);
});

it("[TC-PDDESKTOP-053] an older server and a failed install are reported, and never carry the token", async () => {
  const f = fixture();
  f.state.answer = "404";
  expect(await f.link.reconcile()).toEqual({ enabled: true, phase: "error", code: "DESKTOP_LINK_UNSUPPORTED" });
  f.state.answer = "ok";
  const run = f.dependencies.run;
  f.dependencies.run = async (executable, args, environment) => args[1] === "install" ? { code: 4, stdout: "", stderr: "Link install failed" } : run(executable, args, environment);
  const failed = await new ServerLink(f.dependencies).reconcile();
  expect(failed).toEqual({ enabled: true, phase: "error", code: "DESKTOP_LINK_INSTALL_FAILED" });
  expect(f.logs.length).toBeGreaterThan(0);
  expectNoTokenOutside(f, failed);
});

it("[TC-PDDESKTOP-056] a start without a session leaves an installed link alone and says it is still reachable", async () => {
  const f = fixture();
  await f.link.reconcile();
  const before = { config: f.machine.files.get(f.config)!.data, runs: f.runs.length };
  f.state.signedIn = false;
  const started = new ServerLink(f.dependencies);
  expect(await started.reconcile()).toEqual({ enabled: true, phase: "reachable" });
  expect(await started.status()).toEqual({ enabled: true, phase: "reachable" });
  expect(f.machine.services.has(f.name)).toBe(true);
  expect(f.machine.files.get(f.config)!.data).toBe(before.config);
  // Nothing but `link status`: no removal, no install, no server call.
  expect(f.runs.slice(before.runs).every(run => run.args[1] === "status")).toBe(true);
  expect(f.requests).toHaveLength(1);
  // Signing in again as the same account to the same server keeps it without a mint.
  f.state.signedIn = true;
  expect(await started.connected()).toEqual({ enabled: true, phase: "connected" });
  expect(f.posts()).toBe(1);
  expect(f.machine.files.get(f.config)!.data).toBe(before.config);
  // Another account signs in: the old link is removed before a new one is made.
  f.state.target = { ...target, accountKey: "account-b" };
  expect((await started.connected()).phase).toBe("connected");
  const order = f.runs.map(run => run.args[1]).filter(step => step === "remove" || step === "install");
  expect(order.slice(-2)).toEqual(["remove", "install"]);
  expect(f.posts()).toBe(2);
});

it("[TC-PDDESKTOP-057] a session that ends on its own keeps the link", async () => {
  const f = fixture();
  await f.link.reconcile();
  expect(await f.link.sessionEnded()).toEqual({ enabled: true, phase: "reachable" });
  expect(f.machine.services.has(f.name)).toBe(true);
  expect(f.machine.files.has(f.config)).toBe(true);
  expect(f.requests).toHaveLength(1);
  expect(await f.link.connected()).toEqual({ enabled: true, phase: "connected" });
  expect(f.posts()).toBe(1);
});

it("[TC-PDDESKTOP-058] turning the setting off while signed out removes it now and tells the server once at the next sign-in", async () => {
  const f = fixture();
  await f.link.reconcile();
  f.state.signedIn = false;
  const started = new ServerLink(f.dependencies);
  expect(await started.setEnabled(false)).toEqual({ enabled: false, phase: "off", serverNotTold: true });
  expect(f.machine.services.size).toBe(0);
  expect(f.machine.files.has(f.config)).toBe(false);
  expect(f.requests).toHaveLength(1);
  const restarted = new ServerLink(f.dependencies);
  expect(await restarted.reconcile()).toEqual({ enabled: false, phase: "off", serverNotTold: true });
  f.state.signedIn = true;
  expect(await restarted.connected()).toEqual({ enabled: false, phase: "off" });
  expect(f.requests.slice(1)).toEqual([{ method: "DELETE", path: "/desktop/link", body: { deviceId: target.deviceId, key: target.key } }]);
  await restarted.connected();
  expect(f.requests).toHaveLength(2);
  expect(f.posts()).toBe(1);
  expect(f.machine.services.size).toBe(0);
});

it("[TC-PDDESKTOP-059] the setting is saved while the local agent is still starting and applied when it is ready", async () => {
  const f = fixture();
  await f.link.reconcile();
  f.state.agentReady = false;
  const started = new ServerLink(f.dependencies);
  expect(await started.setEnabled(false)).toEqual({ enabled: false, phase: "off" });
  expect(JSON.parse(f.machine.files.get(`${f.directory}/link-setting.json`)!.data)).toEqual({ enabled: false });
  expect(f.machine.services.has(f.name)).toBe(true);
  const restarted = new ServerLink(f.dependencies);
  f.state.agentReady = true;
  expect(await restarted.reconcile()).toEqual({ enabled: false, phase: "off" });
  expect(f.machine.services.size).toBe(0);
  expect(f.requests.at(-1)?.method).toBe("DELETE");
});

/** Installed for the workspace of `target`, and then the sign-in is in another one. */
async function afterMove(account: ServerLinkAccount, next?: ServerLinkTarget): Promise<ReturnType<typeof fixture>> {
  const f = fixture();
  await f.link.reconcile();
  f.requests.length = 0;
  f.state.account = account; f.state.target = next;
  return f;
}
const elsewhere: ServerLinkAccount = { serverUrl: target.serverUrl, accountKey: "account-b", userId: "user-1" };
const gone = (f: ReturnType<typeof fixture>) => ({ services: f.machine.services.size, config: f.machine.files.has(f.config), record: f.machine.files.has(`${f.directory}/link-desktop.json`) });
const told = { method: "DELETE", path: "/desktop/link", body: { deviceId: target.deviceId, key: target.key } };

it("[TC-PDDESKTOP-119] a workspace that does not take this computer: the link to the one it left goes, and the server hears it", async () => {
  const f = await afterMove(elsewhere);
  expect(await f.link.connected()).toEqual({ enabled: true, phase: "preparing" });
  expect(gone(f)).toEqual({ services: 0, config: false, record: false });
  expect(f.requests).toEqual([told]);
  // Settled: asked again on the timer, there is nothing left to remove.
  await f.link.reconcile();
  expect(f.requests).toHaveLength(1);
});

it("[TC-PDDESKTOP-119] is told again when the server could not be reached", async () => {
  const f = await afterMove(elsewhere);
  f.state.deleteFails = true;
  await f.link.connected();
  expect(gone(f)).toEqual({ services: 0, config: false, record: true });
  f.state.deleteFails = false;
  await f.link.reconcile();
  expect([f.requests, gone(f).record]).toEqual([[told, told], false]);
});

it("[TC-PDDESKTOP-119] the next workspace takes this computer: the old link is ended before the new one is made", async () => {
  const f = await afterMove(elsewhere, { ...target, accountKey: "account-b" });
  expect((await f.link.connected()).phase).toBe("connected");
  expect(f.requests.map(request => request.method)).toEqual(["DELETE", "POST"]);
});

it("[TC-PDDESKTOP-119] another person there cannot end it, and is not asked to", async () => {
  const f = await afterMove({ ...elsewhere, userId: "user-2" });
  await f.link.connected();
  expect([gone(f), f.requests]).toEqual([{ services: 0, config: false, record: false }, []]);
});

it("[TC-PDDESKTOP-119] turning the setting off in the next workspace tells the server, whether or not it takes this computer", async () => {
  for (const next of [undefined, { ...target, accountKey: "account-b" }]) {
    const f = await afterMove(elsewhere, next);
    expect(await f.link.setEnabled(false)).toEqual({ enabled: false, phase: "off" });
    expect([gone(f), f.requests]).toEqual([{ services: 0, config: false, record: false }, [told]]);
  }
  // Another person's sign-in: kept for the one who made it.
  const f = await afterMove({ ...elsewhere, userId: "user-2" });
  expect(await f.link.setEnabled(false)).toEqual({ enabled: false, phase: "off", serverNotTold: true });
  expect(f.requests).toEqual([]);
});

it("[TC-PDDESKTOP-119] the same workspace at a new address of its server keeps the link until it is made there", async () => {
  const moved = { ...target, serverUrl: "https://new.example.test" };
  const f = await afterMove(moved);
  await f.link.connected();
  expect([gone(f).services, f.requests]).toEqual([1, []]);
  f.state.target = moved;
  expect((await f.link.reconcile()).phase).toBe("connected");
  expect(f.requests.map(request => request.method)).toEqual(["DELETE", "POST"]);
  expect(JSON.parse(f.machine.files.get(f.config)!.data)).toMatchObject({ server: moved.serverUrl });
});

it("[TC-PDDESKTOP-119] another server is not told about a link it never made", async () => {
  const f = await afterMove({ serverUrl: "https://other.example.test", accountKey: "account-c", userId: "user-1" });
  await f.link.connected();
  expect([gone(f), f.requests]).toEqual([{ services: 0, config: false, record: false }, []]);
});

it("[TC-PDDESKTOP-119] the same workspace that has not answered yet, or no connection, keeps the link", async () => {
  const f = await afterMove(target);
  expect((await f.link.connected()).phase).toBe("preparing");
  f.state.account = undefined;
  await f.link.reconcile();
  expect([gone(f), f.requests]).toEqual([{ services: 1, config: true, record: true }, []]);
});
