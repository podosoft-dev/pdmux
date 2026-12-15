import { afterEach, describe, expect, it } from "bun:test";
import { DESKTOP_BRIDGE_PATH, DESKTOP_PROTOCOL_VERSION } from "@pdmux/desktop-protocol";
import { Elysia } from "elysia";
import type { AuthSession } from "../auth/auth.service";
import { ServiceRegistry, type AppContext } from "../core/services";
import { Shutdown } from "../core/shutdown";
import { AuthenticatedWebSocket } from "./authenticated-websocket";
import { DESKTOP, desktopModule } from "./desktop.module";
import type { DesktopRouter } from "./desktop-router";

const ORIGIN = "http://desktop.test";
const DEVICE = "6f1c1c4e-2f0a-4d0e-9a4b-3c1d2e3f4a5b";
const previousOrigin = process.env.CORS_ORIGIN;

afterEach(() => {
  if (previousOrigin === undefined) delete process.env.CORS_ORIGIN;
  else process.env.CORS_ORIGIN = previousOrigin;
});

type Credential = "read" | "write" | "admin" | "person";

function sessionOf(credential: Credential): AuthSession {
  const base: AuthSession = { user: { id: "user-1" } as AuthSession["user"], session: {} };
  if (credential === "person") return base;
  return { ...base, apiKey: { keyId: `key-${credential}`, name: null, userId: "user-1", tier: credential, scopes: [], organizationId: null } };
}

/** The real bridge route and the real upgrade; only the session lookup and the peer table are faked. */
async function connect(credential: Credential): Promise<{ opened: boolean; peers: number }> {
  process.env.CORS_ORIGIN = ORIGIN;
  const session = sessionOf(credential);
  let peers = 0;
  const router = {
    client: null,
    service: { pdmux: { auth: { requireSession: async (): Promise<AuthSession> => session } } },
    peerKey: (): string => `user-1:personal:user-1:${DEVICE}`,
    register: (): (() => void) => { peers += 1; return () => { peers -= 1; }; },
  } as unknown as DesktopRouter;
  const services = new ServiceRegistry();
  services.register(DESKTOP, router);
  const plugin = desktopModule.plugin?.({ services, shutdown: new Shutdown() } as unknown as AppContext);
  if (!plugin) throw new Error("The desktop module has no plugin");
  const app = new Elysia().use(plugin).listen({ hostname: "127.0.0.1", port: 0 });
  const port = app.server?.port;
  if (port === undefined) throw new Error("test server did not start");
  const socket = new AuthenticatedWebSocket(
    `ws://127.0.0.1:${port}${DESKTOP_BRIDGE_PATH}?deviceId=${DEVICE}&version=${DESKTOP_PROTOCOL_VERSION}`,
    { headers: { origin: ORIGIN } },
  );
  try {
    const opened = await new Promise<boolean>((resolve) => {
      socket.addEventListener("open", () => resolve(true), { once: true });
      socket.addEventListener("error", () => resolve(false), { once: true });
    });
    const deadline = Date.now() + 400;
    while (peers === 0 && Date.now() < deadline) await Bun.sleep(10);
    return { opened, peers };
  } finally {
    socket.close();
    await app.stop(true);
  }
}

describe("an API key at the desktop bridge", () => {
  it("[TC-PDDESKTOP-061] a read key is refused and registers no peer", async () => {
    expect(await connect("read")).toEqual({ opened: false, peers: 0 });
  });
  it("[TC-PDDESKTOP-062] a write key is refused and registers no peer", async () => {
    expect(await connect("write")).toEqual({ opened: false, peers: 0 });
  });
  it("[TC-PDDESKTOP-063] an admin key is refused, while a person's session still opens the bridge", async () => {
    expect(await connect("admin")).toEqual({ opened: false, peers: 0 });
    expect(await connect("person")).toEqual({ opened: true, peers: 1 });
  });
});
