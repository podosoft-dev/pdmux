import { describe, expect, it } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import type { AuthSession } from "../auth/auth.service";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { automationHttpPlugin } from "./automation.http";

function app(tier: "read" | "write" | null): { get(path: string): Promise<Response> } {
  const user = { id: "u-1", role: "admin", name: "U", email: "u@example.com" } as AuthSession["user"];
  const session = { user, session: {}, ...(tier ? { apiKey: { keyId: "k", name: null, userId: "u-1", tier, scopes: [], organizationId: null } } : {}) } as AuthSession;
  const row = {
    id: "d9", hostId: "h", backend: "native", sessionKey: "s", action: "screen", status: "done", code: "ok", message: "HOST-SENTENCE", textBytes: 0, attempts: 1,
    activity: { state: "busy" }, lines: ["SCREEN-LINE-CANARY"], via: "api", requestedByName: "U", createdAt: new Date(), sentAt: new Date(), finishedAt: new Date(),
  };
  const services = new ServiceRegistry();
  services.register(PDMUX, {
    database: { assertReady: () => undefined }, audit: { recordRequest: async () => undefined },
    auth: { requireSession: async () => session, session: async () => session },
    sessionDispatch: { get: async () => row },
  } as unknown as PdmuxServices);
  const server = new Elysia()
    .onError(({ error, set }) => { if (error instanceof AppException) { set.status = error.statusCode; return { error: { code: error.code } }; } set.status = 500; return { error: "stub" }; })
    .use(automationHttpPlugin({ services } as AppContext));
  return { get: (path) => Promise.resolve(server.handle(new Request(`http://localhost${path}`))) };
}

describe("[TC-PDFLOW-593] a read key gets a dispatch's state, code and times, never the screen's rows", () => {
  it("a person and a write key get the rows; a read key does not", async () => {
    for (const tier of [null, "write"] as const) {
      expect(JSON.stringify(await (await app(tier).get("/terminal/dispatches/d9")).json())).toContain("SCREEN-LINE-CANARY");
    }
    const read = JSON.stringify(await (await app("read").get("/terminal/dispatches/d9")).json());
    expect(read).not.toContain("SCREEN-LINE-CANARY");
    expect(read).not.toContain("HOST-SENTENCE");
    expect(read).toContain('"status":"done"');
    expect(read).toContain('"code":"ok"');
    expect(read).toContain("finishedAt");
  });
});
