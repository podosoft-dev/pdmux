import { ownScopeAccess } from "../testing/own-scope-access";
import { afterEach, describe, expect, it, mock } from "bun:test";
import { TERMINAL_WS_PATH, type AgentDownstream, type TerminalClientFrame } from "@pdmux/protocol";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import { AgentRegistryService, type AgentSocket } from "../agents/agent-registry.service";
import { setAuditRecorder, type AuditEntry } from "../audit/audit-events";
import type { AuthSession } from "../auth/auth.service";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { Shutdown } from "../core/shutdown";
import { DesktopRouter } from "../desktop/desktop-router";
import { resolveScopeId } from "../fleet/session-scope";
import { TerminalRelayService } from "../terminal/terminal-relay.service";
import { PdmuxGateway } from "./pdmux.gateway";
import { pdmuxHttpPlugin } from "./pdmux.http";
import { PDMUX, type PdmuxServices } from "./pdmux.services";
import { createPdmuxWsPlugin } from "./pdmux.ws";

const HOST = "6f1c1c4e-2f0a-4d0e-9a4b-3c1d2e3f4a5b";
const KEY_TEXT = "pdk_the-secret-text-of-a-key";
type Credential = "read" | "write" | "admin" | "person";

/** The session each credential stands for, as `AuthService.session` would return it. */
function sessionOf(credential: Credential): AuthSession {
  const user = { id: "user-1", role: "admin", name: "User", email: "user@example.com" } as AuthSession["user"];
  const base: AuthSession = { user, session: {} };
  if (credential === "person") return base;
  return {
    ...base,
    apiKey: { keyId: `key-${credential}`, name: null, userId: "user-1", tier: credential, scopes: [], organizationId: null },
  };
}

/** The credential a request carries: an API key header, or none for a signed-in person. */
function credentialOf(request: Request): Credential | null {
  const key = request.headers.get("x-api-key");
  if (key) return key.replace(`${KEY_TEXT}-`, "") as Credential;
  return request.headers.get("cookie") === "person" ? "person" : null;
}

class FakeAgent implements AgentSocket {
  readonly frames: AgentDownstream[] = [];
  send(data: string): void { this.frames.push(JSON.parse(data) as AgentDownstream); }
  close(): void { /* unused */ }
  terminalFrames(): TerminalClientFrame[] {
    return this.frames.flatMap((frame) => (frame.type === "terminal" ? [frame.frame] : []));
  }
}

async function until(predicate: () => boolean, timeoutMs = 1_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
  return predicate();
}

interface Stack {
  port: number;
  agent: FakeAgent;
  audits: AuditEntry[];
  stop(): Promise<void>;
}

/** A real API socket listener with the real gateway and relay; only the user lookup and the host table are faked. */
function terminalStack(): Stack {
  const registry = new AgentRegistryService();
  const relay = new TerminalRelayService(registry);
  relay.attach();
  const agent = new FakeAgent();
  registry.register(HOST, agent, "token-1");
  registry.noteWelcomed(HOST, agent);
  const audits: AuditEntry[] = [];
  const restoreAudit = setAuditRecorder({
    record: async (entry) => { audits.push(entry); },
    recordLater: (entry) => { audits.push(entry); },
  });
  const services = {
    database: { assertReady: (): void => undefined },
    auth: {
      session: async (request: Request): Promise<AuthSession | null> => {
        const credential = credentialOf(request);
        return credential ? sessionOf(credential) : null;
      },
    },
    hosts: { get: async () => ({ id: HOST, label: "Host", enabled: true }) },
    fleetSettings: { resolve: async () => ({ terminalBufferBytes: 65_536 }) },
    terminalRelay: relay,
  } as unknown as PdmuxServices;
  const gateway = new PdmuxGateway(services);
  const app = new Elysia()
    .use(createPdmuxWsPlugin(gateway)({ shutdown: new Shutdown() } as unknown as AppContext))
    .listen({ hostname: "127.0.0.1", port: 0 });
  const port = app.server?.port;
  if (port === undefined) throw new Error("test server did not start");
  return {
    port, agent, audits,
    stop: async () => { relay.detach(); restoreAudit(); await app.stop(true); },
  };
}

type HeaderSocket = new (url: string, options: { headers: Record<string, string> }) => WebSocket;
const HeaderWebSocket = globalThis.WebSocket as unknown as HeaderSocket;

function headersFor(credential: Credential): Record<string, string> {
  return credential === "person" ? { cookie: "person" } : { "x-api-key": `${KEY_TEXT}-${credential}` };
}

/** Opens a terminal socket and types into it. `opened` is whether the upgrade completed. */
async function useTerminal(stack: Stack, credential: Credential): Promise<{ opened: boolean; closeCode: number | null }> {
  const socket = new HeaderWebSocket(`ws://127.0.0.1:${stack.port}${TERMINAL_WS_PATH}?hostId=${HOST}`, { headers: headersFor(credential) });
  let closeCode: number | null = null;
  socket.addEventListener("close", (event) => { closeCode = event.code; });
  const opened = await new Promise<boolean>((resolve) => {
    socket.addEventListener("open", () => resolve(true), { once: true });
    socket.addEventListener("error", () => resolve(false), { once: true });
  });
  if (opened) {
    socket.send(JSON.stringify({ type: "open", termId: "t1", target: { kind: "session", session: "main", cols: 80, rows: 24 } }));
    socket.send(JSON.stringify({ type: "input", termId: "t1", data: "id\n" }));
    await until(() => stack.agent.terminalFrames().length >= 2 || closeCode !== null, 600);
  }
  socket.close();
  return { opened, closeCode };
}

let stack: Stack | null = null;
afterEach(async () => { await stack?.stop(); stack = null; });

describe("a read API key at the terminal socket", () => {
  it("[TC-PDTERM-207] is refused and nothing reaches the host", async () => {
    stack = terminalStack();
    const result = await useTerminal(stack, "read");
    // Refused at the upgrade, or closed before a frame is relayed: either way nothing reached the agent.
    expect(result.opened).toBe(false);
    expect(stack.agent.terminalFrames()).toEqual([]);
  });

  it("[TC-PDTERM-208] (positive control) a write key opens a pane and types into it", async () => {
    stack = terminalStack();
    const result = await useTerminal(stack, "write");
    expect(result.opened).toBe(true);
    expect(stack.agent.terminalFrames().map((frame) => frame.type)).toEqual(["open", "input"]);
  });

  it("[TC-PDTERM-209] (positive control) an admin key opens a pane and types into it", async () => {
    stack = terminalStack();
    const result = await useTerminal(stack, "admin");
    expect(result.opened).toBe(true);
    expect(stack.agent.terminalFrames().map((frame) => frame.type)).toEqual(["open", "input"]);
  });

  it("[TC-PDTERM-210] (positive control) a person's signed-in session still opens a pane and types into it", async () => {
    stack = terminalStack();
    const result = await useTerminal(stack, "person");
    expect(result.opened).toBe(true);
    expect(stack.agent.terminalFrames().map((frame) => frame.type)).toEqual(["open", "input"]);
  });

  it("[TC-PDTERM-211] terminal use through a key records the key's id and never its text", async () => {
    stack = terminalStack();
    await useTerminal(stack, "write");
    await until(() => stack!.audits.some((entry) => entry.action === "terminal.open"));
    const opened = stack.audits.find((entry) => entry.action === "terminal.open");
    expect(opened?.metadata).toMatchObject({ apiKeyId: "key-write" });
    expect(JSON.stringify(stack.audits)).not.toContain(KEY_TEXT);
    // A person's own use carries no key id.
    await stack.stop();
    stack = terminalStack();
    await useTerminal(stack, "person");
    await until(() => stack!.audits.some((entry) => entry.action === "terminal.open"));
    expect(stack.audits.find((entry) => entry.action === "terminal.open")?.metadata).not.toHaveProperty("apiKeyId");
  });
});

/** The host file routes with a faked agent side; each call says which root it was asked for. */
function filesApp(as: AuthSession | null): { handle(request: Request): Response | Promise<Response>; reached: ReturnType<typeof mock> } {
  const reached = mock((..._args: unknown[]) => undefined);
  const chunk = mock(async (...args: unknown[]) => { reached(...args); return { data: "", size: 0, eof: true, error: null }; });
  const pdmux = {
    database: { assertReady: (): void => undefined },
    auth: {
      // Nobody signed in: what Better Auth's guard answers.
      requireSession: mock(async () => { if (!as) throw new AppException("UNAUTHORIZED", "Sign in", 401); return as; }),
      requireAdmin: mock(async () => as), session: mock(async () => as),
    },
    audit: { recordRequest: mock(async () => undefined) },
    access: ownScopeAccess(),
    agentFiles: {
      list: async (...args: unknown[]) => { reached(...args); return { path: "", entries: [], error: null }; },
      read: async (...args: unknown[]) => { reached(...args); return { path: "a", lines: [], error: null }; },
      resolve: async (...args: unknown[]) => { reached(...args); return []; },
      chunk,
    },
  } as unknown as PdmuxServices;
  const services = new ServiceRegistry();
  services.register(PDMUX, pdmux);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) { set.status = error.statusCode; return { error: { code: error.code } }; }
      return undefined;
    })
    .use(pdmuxHttpPlugin({ services } as AppContext));
  return { handle: (request) => app.handle(request), reached };
}

const FILE_URLS: Record<string, string[]> = {
  list: ["/hosts/host-1/files?path=.ssh"],
  content: ["/hosts/host-1/files/content?path=.ssh%2Fkey", "/hosts/host-1/files/content?path=%2Ftmp%2Fs%2Fa&root=temp"],
  resolve: ["/hosts/host-1/files/resolve?session=%243&path=a.ts"],
  download: ["/hosts/host-1/files/download?path=.ssh%2Fkey", "/hosts/host-1/files/download?path=%2Ftmp%2Fs%2Fa&root=temp"],
};

async function statusOf(credential: Credential, url: string): Promise<{ status: number; reached: number }> {
  const app = filesApp(sessionOf(credential));
  const response = await app.handle(new Request(`http://localhost${url}`));
  return { status: response.status, reached: app.reached.mock.calls.length };
}

async function expectTiers(kind: string): Promise<void> {
  for (const url of FILE_URLS[kind] ?? []) {
    const read = await statusOf("read", url);
    expect({ url, ...read }).toEqual({ url, status: 403, reached: 0 });
    expect((await statusOf("write", url)).status).toBe(200);
    expect((await statusOf("admin", url)).status).toBe(200);
    expect((await statusOf("person", url)).status).toBe(200);
  }
}

describe("a read API key at the host file routes", () => {
  it("[TC-PDFILE-079] cannot list a folder (write, admin and a person can)", async () => { await expectTiers("list"); });
  it("[TC-PDFILE-080] cannot read a file, from the home or the temporary root", async () => { await expectTiers("content"); });
  it("[TC-PDFILE-081] cannot resolve a path", async () => { await expectTiers("resolve"); });
  it("[TC-PDFILE-082] cannot download a file, from the home or the temporary root", async () => { await expectTiers("download"); });

  it("[TC-PDFILE-103] copying a whole file asks the download route, which gives it to nobody who may not see the file", async () => {
    // The address `files.url` of the web app makes for a file of the temporary folder and for one with spaces and Hangul.
    for (const path of ["/tmp/s/a.md&root=temp", "\ubcf4\uace0 \uc11c.md"]) {
      const [name, root] = path.split("&");
      const url = `http://localhost/hosts/host-1/files/download?path=${encodeURIComponent(name ?? "")}${root ? `&${root}` : ""}`;
      for (const [who, status] of [[null, 401], ["read", 403]] as const) {
        const app = filesApp(who ? sessionOf(who) : null);
        expect((await app.handle(new Request(url))).status, String(who)).toBe(status);
        expect(app.reached).not.toHaveBeenCalled();
      }
      // A person gets it, and only of a host of their own organization: the host is looked up under it.
      const person = sessionOf("person");
      const app = filesApp(person);
      expect((await app.handle(new Request(url))).status).toBe(200);
      expect(app.reached.mock.calls[0]?.slice(0, 3)).toEqual([resolveScopeId(person), "host-1", name]);
    }
  });

  it("[TC-PDFILE-083] cannot reach a desktop-bound host's files through the desktop router either", async () => {
    const forward = async (credential: Credential): Promise<string> => {
      const session = sessionOf(credential);
      const service = {
        pdmux: { auth: { requireSession: async () => session } },
        binding: async () => undefined,
        hasForeignBinding: async () => false,
        lock: { acquire: async () => () => undefined },
      };
      const router = new DesktopRouter(service as never, null);
      const result = await router.forward(new Request(`http://localhost/hosts/${HOST}/files/content?path=.ssh%2Fkey`)).then(() => "passed", (error: unknown) => (error instanceof AppException ? `${error.statusCode} ${error.code}` : "other"));
      return result;
    };
    expect(await forward("read")).toBe("403 API_KEY_FORBIDDEN");
    expect(await forward("write")).toBe("passed");
    expect(await forward("person")).toBe("passed");
  });
});

/** Every route the file transfers and the git content readers answer on, as method and path. */
const TRANSFER_ROUTES: Array<[string, string]> = [
  ["GET", "/hosts/host-1/file-transfers"],
  ["POST", "/hosts/host-1/file-transfers"],
  ["GET", "/hosts/host-1/file-transfers/t-1"],
  ["DELETE", "/hosts/host-1/file-transfers/t-1"],
  ["GET", "/hosts/host-1/file-transfers/t-1/entries"],
  ["POST", "/hosts/host-1/file-transfers/t-1/control"],
  ["POST", "/hosts/host-1/file-transfers/t-1/entries/e-1/decision"],
  ["POST", "/hosts/host-1/file-transfers/t-1/entries/e-1/reconcile"],
  ["PUT", "/hosts/host-1/file-transfers/t-1/entries/e-1/chunk"],
  ["POST", "/hosts/host-1/file-transfers/t-1/entries/e-1/commit"],
  ["GET", "/hosts/host-1/file-transfers/t-1/download"],
];
const GIT_CONTENT_ROUTES: Array<[string, string]> = [
  ["GET", "/hosts/host-1/repos/r-1/working-diff"],
  ["GET", "/hosts/host-1/repos/r-1/commits/abc/detail"],
  ["GET", "/hosts/host-1/repos/r-1/commits/abc/blob?path=a"],
];
const GIT_NAME_ROUTES: Array<[string, string]> = [
  ["GET", "/hosts/host-1/repos"],
  ["GET", "/hosts/host-1/repos/r-1"],
  ["GET", "/hosts/host-1/repos/r-1/commits/abc/tree"],
];

/** Services that count every use: a refusal must happen before any of them is touched. */
function recordingApp(as: AuthSession): { handle(request: Request): Response | Promise<Response>; touched: string[] } {
  const touched: string[] = [];
  const watch = (name: string): object =>
    new Proxy({}, { get: (_t, key) => (..._a: unknown[]) => { touched.push(`${name}.${String(key)}`); throw new Error("stub"); } });
  const pdmux = {
    database: { assertReady: (): void => undefined },
    auth: { requireSession: async () => as, requireAdmin: async () => as, session: async () => as, requireInteractiveSession: async () => { if (as.apiKey) throw new AppException("API_KEY_FORBIDDEN", "no", 403); return as; } },
    audit: { recordRequest: async () => undefined },
    access: ownScopeAccess(),
    userMcpKeys: watch("userMcpKeys"), transfers: watch("transfers"), fileTransfers: watch("fileTransfers"), agentFiles: watch("agentFiles"), repos: watch("repos"), git: watch("git"),
  } as unknown as PdmuxServices;
  const services = new ServiceRegistry();
  services.register(PDMUX, pdmux);
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) { set.status = error.statusCode; return { error: { code: error.code } }; }
      set.status = 500;
      return { error: "stub" };
    })
    .use(pdmuxHttpPlugin({ services } as AppContext));
  return { handle: (request) => app.handle(request), touched };
}

async function callAs(credential: Credential, method: string, path: string): Promise<{ status: number; touched: string[] }> {
  const app = recordingApp(sessionOf(credential));
  const init: RequestInit = { method };
  if (method === "POST") {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(path.endsWith("/file-transfers")
      ? { id: "6f1c1c4e-2f0a-4d0e-9a4b-3c1d2e3f4a5c", direction: "download", basePath: "", selection: ["a"] }
      : path.endsWith("/control") ? { action: "cancel" } : { action: "skip" });
  }
  const response = await app.handle(new Request(`http://localhost${path}`, init));
  return { status: response.status, touched: app.touched };
}

async function expectKeyTiers(routes: Array<[string, string]>): Promise<void> {
  for (const [method, path] of routes) {
    const read = await callAs("read", method, path);
    expect({ method, path, ...read }).toEqual({ method, path, status: 403, touched: [] });
    for (const credential of ["write", "admin", "person"] as const) {
      const other = await callAs(credential, method, path);
      expect({ method, path, credential, refused: other.status === 403 }).toEqual({ method, path, credential, refused: false });
    }
  }
}

describe("a read API key at the transfer and git content routes", () => {
  it("[TC-PDFILE-084] cannot list, read, create, cancel or download a transfer (write, admin and a person can)", async () => { await expectKeyTiers(TRANSFER_ROUTES); });
  it("[TC-PDFILE-085] cannot read a working diff, a commit's patch or a file at a commit", async () => { await expectKeyTiers(GIT_CONTENT_ROUTES); });
  it("[TC-PDFILE-086] still sees the repository list, the graph and the names in a commit", async () => {
    for (const [method, path] of GIT_NAME_ROUTES) {
      expect({ path, refused: (await callAs("read", method, path)).status === 403 }).toEqual({ path, refused: false });
    }
  });
  it("[TC-PDDESKTOP-064] a read key cannot reach a desktop-bound host's transfers or git content through the desktop router", async () => {
    for (const path of ["file-transfers", "file-transfers/t-1/entries", "repos/r-1/working-diff", "repos/r-1/commits/abc/detail", "repos/r-1/commits/abc/blob"]) {
      for (const method of ["GET", "POST"]) {
        const session = sessionOf("read");
        const service = {
          pdmux: { auth: { requireSession: async () => session } },
          binding: async () => undefined,
          hasForeignBinding: async () => false,
          lock: { acquire: async () => () => undefined },
        };
        const router = new DesktopRouter(service as never, null);
        const result = await router.forward(new Request(`http://localhost/hosts/${HOST}/${path}`, { method })).then(() => "passed", (error: unknown) => (error instanceof AppException ? `${error.statusCode} ${error.code}` : "other"));
        expect({ path, method, result }).toEqual({ path, method, result: "403 API_KEY_FORBIDDEN" });
      }
    }
  });
});

describe("an API key and the MCP tokens of a person's account", () => {
  it("[TC-PDMCP-165] no key, at any tier, makes or revokes an MCP token; a person reaches the service", async () => {
    for (const [method, path] of [["POST", "/account/mcp-tokens"], ["DELETE", "/account/mcp-tokens/t-1"]] as const) {
      for (const credential of ["read", "write", "admin"] as const) {
        const app = recordingApp(sessionOf(credential));
        const response = await app.handle(new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? JSON.stringify({ label: "x", tier: "read" }) : undefined }));
        expect({ method, credential, status: response.status, touched: app.touched }).toEqual({ method, credential, status: 403, touched: [] });
      }
      const person = recordingApp(sessionOf("person"));
      await person.handle(new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? JSON.stringify({ label: "x", tier: "read" }) : undefined }));
      if (method === "DELETE") expect(person.touched.some((entry) => entry.startsWith("userMcpKeys."))).toBe(true);
    }
  });
});
