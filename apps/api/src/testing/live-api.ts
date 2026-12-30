import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_KEY_HEADER, AGENT_WS_PATH, TERMINAL_WS_PATH, type AgentAiClis, type AgentAiCliState, type AgentCredentialAbility, type AgentCredentials, type AgentCredentialState } from "@pdmux/protocol";

/**
 * A real API for a test: the server build in a process of its own, on SQLite, with real accounts,
 * organizations and keys, asked over HTTP. Who may do what is decided by several layers (the request
 * guard, the session, the route, the service), and only all of them together give the answer a person
 * or a key gets.
 */

/** The credentials of one caller, as request headers. */
export type Who = Record<string, string>;

export interface Answer {
  status: number;
  /** The error's code, and its reason when it has one: `API_KEY_FORBIDDEN(admin-tier)`. */
  code: string | null;
  body: Record<string, unknown>;
}

export interface LiveApi {
  port: number;
  /** The SQLite file the server uses, to put a row in a state no route makes. */
  databaseFile: string;
  /** Every route the server has, as Elysia lists it. */
  routes: Array<{ method: string; path: string }>;
  /** `body` is sent as JSON, or as it is when it is a form. */
  ask(who: Who, method: string, path: string, body?: unknown): Promise<Answer>;
  /** Signs a person in; the first call for an address makes the account. */
  signIn(email: string): Promise<{ id: string; who: Who }>;
  /** Connects something that answers as a host's agent; `seen` is what reached it, terminals only. */
  connectAgent(token: string, credentials?: CredentialsAgent, options?: AgentOptions): Promise<{ seen: string[]; close(): void }>;
  /** `who` may hold any header of the upgrade, such as `origin`; none is added. */
  openTerminal(who: Who, hostId: string): Promise<LiveTerminal>;
  /** Everything the server has written, to its output and its error output. */
  logs(): string;
  /** Makes the server ask now whether its open terminals' people may still use them. */
  sweep(): void;
  stop(): Promise<void>;
  /** Asks the server to stop as an orchestrator does, and waits until it has. `stop` is still to be called. */
  end(): Promise<void>;
}

export interface LiveTerminal {
  /** False when the server refused the connection. */
  opened: boolean;
  /** The server's close, once there is one. */
  closed: { code: number; reason: string } | null;
  send(frame: Record<string, unknown>): void;
  close(): void;
}

/** The part of an agent that keeps credentials; without it the hello says that there is none. */
export interface CredentialsAgent {
  ability: AgentCredentialAbility;
  /** The answer to a list, null for none. */
  take(list: AgentCredentials): AgentCredentialState | null;
  /** Runs commands and jobs: every other frame it is sent, and what answers it. */
  runs?(frame: Record<string, unknown>, answer: (frame: Record<string, unknown>) => void): void;
}

export interface AgentOptions {
  verify?: boolean;
  /** Installs AI CLIs: the answer to a list, null for none. Without it the hello does not say so. */
  aiClis?(list: AgentAiClis): AgentAiCliState | null;
  /** More of what the hello says, over what it says by default. */
  hello?: Record<string, unknown>;
  /** Sees every frame the server sends, and may answer at any later time. */
  frames?(frame: Record<string, unknown>, send: (frame: Record<string, unknown>) => void): void;
}

type HeaderSocket = new (url: string, options: { headers: Record<string, string> }) => WebSocket;
const HeaderWebSocket = globalThis.WebSocket as unknown as HeaderSocket;

/** Waits for something the server does on its own time. */
export async function until(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(10);
  return predicate();
}

export const LIVE_ADMIN = "admin@example.com";
/** The one address the server lists as its own page. */
export const LIVE_PAGE = "http://127.0.0.1:5001";
export const LIVE_PASSWORD = "Live-api-test-passw0rd!";
/** A request that streams or waits for a host counts as let through. */
const WAIT_MS = 1_500;
/** The sign-in library's routes do neither; hashing passwords only takes its time on a busy machine. */
const AUTH_WAIT_MS = 10_000;
const API = join(__dirname, "../..");

export async function startLiveApi(more: Record<string, string> = {}): Promise<LiveApi> {
  const dir = await mkdtemp(join(tmpdir(), "pdmux-live-api-"));
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "", HOME: dir, NODE_ENV: "development", HOST: "127.0.0.1", PORT: "0",
    DATABASE_PROVIDER: "sqlite", DATABASE_URL: `sqlite://${join(dir, "live.sqlite")}`, CACHE_PROVIDER: "memory",
    OBJECT_STORAGE_PROVIDER: "local", LOCAL_STORAGE_PATH: join(dir, "files"), EVENTS_PROVIDER: "memory", JOBS_PROVIDER: "local",
    BETTER_AUTH_SECRET: "live-api-test-secret-of-at-least-thirty-two-characters", BETTER_AUTH_URL: "http://127.0.0.1:5002",
    CORS_ORIGIN: LIVE_PAGE, ADMIN_EMAILS: LIVE_ADMIN, LOG_LEVEL: "error", PODOKIT_DEV_MIGRATE: "false",
    // No search domain: a network that answers every name under its own would resolve the names a test means to be unknown.
    LOCALDOMAIN: "",
    RATE_LIMIT_MAX: "1000000", RATE_LIMIT_AUTH_MAX: "1000000", RATE_LIMIT_RUNTIME_MAX: "1000000",
    ...more,
  };
  const step = async (args: string[], extra: Record<string, string> = {}): Promise<void> => {
    const child = Bun.spawn([process.execPath, ...args], { cwd: API, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0) throw new Error(`${args.join(" ")} ended with ${code}\n${out}\n${err}`);
  };
  let server: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  const stop = async (): Promise<void> => {
    server?.kill("SIGKILL");
    await server?.exited;
    await rm(dir, { recursive: true, force: true });
  };
  try {
    await step(["src/desktop-migrate.ts"]);
    await step(["scripts/bootstrap-admin.mjs"], { ADMIN_BOOTSTRAP_EMAIL: LIVE_ADMIN, ADMIN_BOOTSTRAP_PASSWORD: LIVE_PASSWORD });
    server = Bun.spawn([process.execPath, "src/testing/live-api.main.ts"], { cwd: API, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const errors = errorOutput(server.stderr);
    const ready = await readyLine(server.stdout);
    if (!ready) throw new Error(`The API did not start: ${await errors.all}`);
    const origin = `http://127.0.0.1:${ready.port}`;

    const request = async (who: Who, method: string, path: string, body?: unknown): Promise<Response> =>
      fetch(`${origin}${path}`, {
        method, redirect: "manual", signal: AbortSignal.timeout(path.startsWith("/api/auth/") ? AUTH_WAIT_MS : WAIT_MS),
        headers: { origin: env.CORS_ORIGIN ?? "", ...(body === undefined || body instanceof FormData ? {} : { "content-type": "application/json" }), ...who },
        ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
      });
    const ask: LiveApi["ask"] = async (who, method, path, body) => {
      try {
        const response = await request(who, method, path, body);
        const stream = response.headers.get("content-type")?.includes("event-stream") === true;
        if (stream) { void response.body?.cancel(); return { status: response.status, code: null, body: {} }; }
        const parsed = asRecord(await response.text());
        const error = asRecord(parsed.error ?? parsed);
        const reason = asRecord(error.details).reason;
        const code = response.status >= 400 && typeof error.code === "string" ? `${error.code}${typeof reason === "string" ? `(${reason})` : ""}` : null;
        return { status: response.status, code, body: parsed };
      } catch (error) {
        if (error instanceof DOMException && error.name === "TimeoutError") return { status: 0, code: "WAITS", body: {} };
        throw error;
      }
    };
    const known = new Set([LIVE_ADMIN]);
    const signIn: LiveApi["signIn"] = async (email) => {
      if (!known.has(email)) {
        const said = errors.text().length;
        const made = await ask({}, "POST", "/api/auth/sign-up/email", { email, password: LIVE_PASSWORD, name: email.split("@")[0] });
        if (made.status !== 200) {
          // The answer is a general one; why is only in what the server writes, and that comes over a pipe of its own.
          await until(() => errors.text().includes("[Better Auth]", said), 1_000);
          throw new Error(`sign-up ${email}: ${made.status} ${JSON.stringify(made.body)}\nThe server wrote: ${errors.text().slice(said) || "nothing"}`);
        }
        known.add(email);
      }
      const response = await request({}, "POST", "/api/auth/sign-in/email", { email, password: LIVE_PASSWORD });
      const body = asRecord(await response.text());
      if (response.status !== 200) throw new Error(`sign-in ${email}: ${response.status} ${JSON.stringify(body)}`);
      return { id: String(asRecord(body.user).id), who: { cookie: response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ") } };
    };
    const connectAgent: LiveApi["connectAgent"] = async (token, credentials, options) => {
      const seen: string[] = [];
      const socket = new HeaderWebSocket(`ws://127.0.0.1:${ready.port}${AGENT_WS_PATH}${options?.verify ? "?mode=verify" : ""}`, { headers: { [AGENT_KEY_HEADER]: token } });
      let greeted = false;
      socket.addEventListener("message", (event) => {
        const frame = asRecord(String(event.data));
        if (frame.type === "ping") socket.send(JSON.stringify({ type: "pong", ts: frame.ts }));
        else greeted = true;
        if (frame.type === "credentials") {
          const state = credentials?.take(frame.credentials as AgentCredentials) ?? null;
          if (state) socket.send(JSON.stringify({ type: "credentialState", state }));
        }
        const send = (answer: Record<string, unknown>): void => socket.send(JSON.stringify(answer));
        credentials?.runs?.(frame, send);
        options?.frames?.(frame, send);
        if (frame.type === "aiClis") {
          const state = options?.aiClis?.(frame.aiClis as AgentAiClis) ?? null;
          if (state) socket.send(JSON.stringify({ type: "aiCliState", state }));
        }
        if (frame.type !== "terminal") return;
        const inner = asRecord(frame.frame);
        seen.push(`${String(inner.type)}${typeof inner.data === "string" ? ` ${inner.data}` : ""}`);
      });
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "hello", hello: {
        protocolVersion: 1, agentVersion: "9.9.9", hostname: "live", os: "linux", arch: "amd64", capabilities: credentials?.runs ? ["exec"] : [],
        ...(credentials?.runs ? { commands: { execOutput: true, jobs: true } } : {}),
        terminal: { nativeSessions: true, screenProtocol: 1 },
        ...(credentials ? { credentials: credentials.ability } : {}),
        ...(options?.aiClis ? { aiClis: { install: true } } : {}),
        ...options?.hello,
      } })));
      if (!(await until(() => greeted))) throw new Error("The server did not greet the agent");
      return { seen, close: () => socket.close() };
    };
    const openTerminal: LiveApi["openTerminal"] = async (who, hostId) => {
      const socket = new HeaderWebSocket(`ws://127.0.0.1:${ready.port}${TERMINAL_WS_PATH}?hostId=${hostId}`, { headers: who });
      const terminal: LiveTerminal = {
        opened: false, closed: null,
        send: (frame) => socket.send(JSON.stringify(frame)), close: () => socket.close(),
      };
      socket.addEventListener("close", (event) => { terminal.closed = { code: event.code, reason: event.reason }; });
      terminal.opened = await new Promise<boolean>((resolve) => {
        socket.addEventListener("open", () => resolve(true), { once: true });
        socket.addEventListener("error", () => resolve(false), { once: true });
      });
      return terminal;
    };
    const sweep = (): void => { server?.kill("SIGUSR2"); };
    const end = async (): Promise<void> => { server?.kill("SIGTERM"); await server?.exited; };
    return { end, logs: () => `${ready.output()}\n${errors.text()}`, port: ready.port, databaseFile: join(dir, "live.sqlite"), routes: ready.routes, ask, signIn, connectAgent, openTerminal, sweep, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  let parsed = value;
  if (typeof value === "string") { try { parsed = JSON.parse(value); } catch { return {}; } }
  return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

/** What the server writes to its error output: so far, and once it has ended. */
function errorOutput(stderr: ReadableStream<Uint8Array>): { text(): string; all: Promise<string> } {
  let text = "";
  const all = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stderr) text += decoder.decode(chunk, { stream: true });
    return text;
  })();
  return { text: () => text, all };
}

/** The server's one line of JSON. What it prints afterwards is read on, so its pipe never closes or fills. */
async function readyLine(stdout: ReadableStream<Uint8Array>): Promise<(Pick<LiveApi, "port" | "routes"> & { output(): string }) | null> {
  const reader = stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return null;
    text += decoder.decode(value, { stream: true });
    const line = text.split("\n").slice(0, -1).find((entry) => entry.startsWith('{"port":'));
    if (!line) continue;
    void (async () => {
      for (let next = await reader.read(); !next.done; next = await reader.read()) text += decoder.decode(next.value, { stream: true });
    })().catch(() => undefined);
    return { ...(JSON.parse(line) as Pick<LiveApi, "port" | "routes">), output: () => text };
  }
}
