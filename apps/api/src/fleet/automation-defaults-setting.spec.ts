import { describe, expect, it, mock } from "bun:test";
import { Elysia } from "elysia";
import "reflect-metadata";

import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { ServiceRegistry, type AppContext } from "../core/services";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { FakeRepository } from "../testing/fake-repository";
import { FleetSetting } from "./fleet-setting.entity";
import { FLEET_SETTING_DEFAULTS, resolveFleetSettings } from "./fleet-settings";
import { FleetSettingsService } from "./fleet-settings.service";

const ORG = "org-a";
const KEYS = ["automatedInputDefault", "wakeOnNotesDefault"] as const;

describe("[TC-PDAUTO-481] the shared settings hold what a session nobody decided for takes", () => {
  it("[TC-PDAUTO-481] both start on, and are saved apart and per organization", async () => {
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    for (const key of KEYS) {
      expect([key, FLEET_SETTING_DEFAULTS[key], resolveFleetSettings([])[key]]).toEqual([key, true, true]);
      const other = KEYS.find((candidate) => candidate !== key)!;
      const off = await settings.update(ORG, { [key]: false });
      expect([key, off[key], off[other], (await settings.resolve("org-b"))[key]]).toEqual([key, false, true, true]);
      expect((await settings.update(ORG, { [key]: true }))[key]).toBe(true);
    }
  });

  it("[TC-PDAUTO-481] an administrator changes them through the settings route, which records who and the values; a member cannot", async () => {
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    const recorded: unknown[] = [];
    let role = "user";
    const session = (): AuthSession => ({ user: { id: "u1", name: "Pat", email: "pat@example.test", role }, session: { activeOrganizationId: ORG } }) as unknown as AuthSession;
    const services = new ServiceRegistry();
    services.register(PDMUX, {
      database: { assertReady: () => undefined },
      auth: { requireSession: mock(async () => session()), session: mock(async () => session()) },
      audit: { recordRequest: mock(async (action: string, _request: Request, by: AuthSession, target: Record<string, unknown>) => { recorded.push([action, by.user.id, target]); }) },
      fleetSettings: settings,
    } as unknown as PdmuxServices);
    const app = new Elysia()
      .onError(({ error, set }) => {
        if (!(error instanceof AppException)) return undefined;
        set.status = error.statusCode;
        return { code: error.code };
      })
      .use(pdmuxHttpPlugin({ services } as AppContext));
    const put = (body: Record<string, unknown>): Promise<Response> =>
      app.handle(new Request("http://pdmux.test/fleet/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

    expect((await put({ automatedInputDefault: false })).status).toBe(403);
    expect([(await settings.resolve(ORG)).automatedInputDefault, recorded]).toEqual([true, []]);
    role = "admin";
    const saved = await put({ automatedInputDefault: false, wakeOnNotesDefault: false });
    expect([saved.status, await saved.json()]).toMatchObject([200, { automatedInputDefault: false, wakeOnNotesDefault: false }]);
    expect(recorded).toMatchObject([["fleet.settings.update", "u1", { type: "fleet-settings", metadata: { settings: { automatedInputDefault: false, wakeOnNotesDefault: false } } }]]);
    expect((await put({ wakeOnNotesDefault: "false" })).status).toBe(400);
  });
});
