import { afterEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import type { DataSource } from "typeorm";
import { renderError } from "../app";
import type { AuthSession } from "../auth/auth.service";
import { createAppDataSource, createDataSourceOptions } from "../database/app-data-source";
import type { HostsService } from "../hosts/hosts.service";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { PrefsService } from "../prefs/prefs.service";
import { UserHostPref } from "../prefs/user-host-pref.entity";
import { UserLayout } from "../prefs/user-layout.entity";
import { ServiceRegistry, type AppContext } from "../core/services";
import { Shutdown } from "../core/shutdown";
import { DesktopRecord } from "./desktop-record.entity";
import { DESKTOP, desktopModule } from "./desktop.module";
import type { DesktopRouter } from "./desktop-router";
import { DesktopService } from "./desktop.service";

let source: DataSource | undefined;
afterEach(async () => { if (source?.isInitialized) await source.destroy(); source = undefined; });

interface Server {
  handle(request: Request): Response | Promise<Response>;
}

async function app(): Promise<Server> {
  source = createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: "sqlite://:memory:" }));
  await source.initialize();
  const session: AuthSession = { user: { id: "user-1" } as AuthSession["user"], session: {} };
  const prefs = new PrefsService(source.getRepository(UserLayout), source.getRepository(UserHostPref), {} as HostsService);
  const pdmux = { prefs, hosts: { list: async () => [] }, auth: { requireSession: async (): Promise<AuthSession> => session } } as unknown as PdmuxServices;
  const router = { client: null, service: new DesktopService(pdmux, source.getRepository(DesktopRecord)) } as unknown as DesktopRouter;
  const services = new ServiceRegistry();
  services.register(DESKTOP, router);
  const plugin = desktopModule.plugin?.({ services, shutdown: new Shutdown() } as unknown as AppContext);
  if (!plugin) throw new Error("The desktop module has no plugin");
  return new Elysia().onError(({ code, error, path, set }) => renderError(code, error, path, set as never)).use(plugin);
}

const post = async (server: Server, body: BodyInit | undefined, headers: Record<string, string> = { "content-type": "application/json" }): Promise<Response> =>
  await server.handle(new Request("http://localhost/desktop/sync", { method: "POST", headers, ...(body !== undefined ? { body } : {}) }));

describe("[TC-PDDESKTOP-066] a sync request that is not a sync batch is answered 400 with the reason", () => {
  it("[TC-PDDESKTOP-066] answers an empty body, an empty object and a body of another shape with 400 and a sentence, never 500", async (): Promise<void> => {
    const server = await app();
    for (const [name, response] of [
      ["no body", await post(server, undefined, {})],
      ["empty object", await post(server, "{}")],
      ["unknown shape", await post(server, JSON.stringify({ hello: "world", changes: "nope" }))],
      ["a list", await post(server, "[1, 2]")],
    ] as const) {
      const body = (await response.json()) as { error?: { code?: string; message?: string }; code?: string; message?: string };
      const code = body.error?.code ?? body.code;
      const message = body.error?.message ?? body.message ?? "";
      expect({ name, status: response.status, code }).toEqual({ name, status: 400, code: "DESKTOP_RECORD_INVALID" });
      expect(message.startsWith("The sync request is not valid: ")).toBe(true);
      expect(message.length).toBeGreaterThan(40);
      // The body the caller sent is not repeated back.
      expect(message).not.toContain("world");
    }
  });

  it("[TC-PDDESKTOP-066] still takes a real batch", async (): Promise<void> => {
    const server = await app();
    const response = await post(server, JSON.stringify({ version: 1, deviceId: crypto.randomUUID(), name: "Desktop", changes: [] }));
    expect(response.status).toBe(200);
  });
});
