import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import "reflect-metadata";

import { buildAgentConfig } from "../agents/agent-config.service";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { ServiceRegistry, type AppContext } from "../core/services";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { FakeRepository } from "../testing/fake-repository";
import { UpdateFleetSettingsDto } from "./dto/update-fleet-settings.dto";
import { FleetSetting } from "./fleet-setting.entity";
import { FLEET_SETTING_DEFAULTS, resolveFleetSettings } from "./fleet-settings";
import { FleetSettingsService } from "./fleet-settings.service";

const ORG = "org-a";

describe("[TC-PDCOORD-135] how many days notes are kept is an organization's setting", () => {
  it("[TC-PDCOORD-135] is 30 until somebody changes it, and a stored value outside 0 to 90 is held to it", () => {
    expect(FLEET_SETTING_DEFAULTS.sessionNoteRetentionDays).toBe(30);
    expect(resolveFleetSettings([]).sessionNoteRetentionDays).toBe(30);
    const stored = (value: string): number => resolveFleetSettings([{ key: "sessionNoteRetentionDays", value }]).sessionNoteRetentionDays;
    expect([stored("0"), stored("7"), stored("90"), stored("-1"), stored("365"), stored("soon")]).toEqual([0, 7, 90, 0, 90, 30]);
  });

  it("[TC-PDCOORD-135] takes whole days from 0 to 90 and refuses anything else", () => {
    for (const days of [0, 1, 30, 90]) expect(dto(UpdateFleetSettingsDto, { sessionNoteRetentionDays: days }).sessionNoteRetentionDays).toBe(days);
    for (const days of [-1, 91, 1.5, "30", Number.NaN]) {
      expect(() => dto(UpdateFleetSettingsDto, { sessionNoteRetentionDays: days })).toThrow("sessionNoteRetentionDays");
    }
  });

  it("[TC-PDCOORD-135] is changed by who may change the other retention settings, per organization", async () => {
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    const audited: string[] = [];
    const services = new ServiceRegistry();
    const as: Record<string, unknown> = {
      member: { user: { id: "u1", role: "user" }, session: { activeOrganizationId: ORG } },
      admin: { user: { id: "u2", role: "admin" }, session: { activeOrganizationId: ORG } },
      "admin-write-key": { user: { id: "u2", role: "admin" }, session: { activeOrganizationId: ORG }, apiKey: { keyId: "k", tier: "write" } },
    };
    services.register(PDMUX, {
      database: { assertReady: (): void => undefined },
      auth: { requireSession: async (request: Request) => as[request.headers.get("x-who") ?? ""] },
      audit: { recordRequest: async (action: string) => { audited.push(action); } },
      fleetSettings: settings,
    } as unknown as PdmuxServices);
    const app = new Elysia()
      .onError(({ error, set }) => {
        if (!(error instanceof AppException)) return undefined;
        set.status = error.statusCode;
        return { code: error.code };
      })
      .use(pdmuxHttpPlugin({ services } as AppContext));
    const put = async (person: string, body: Record<string, number>): Promise<number> => (await app.handle(new Request("http://pdmux.test/fleet/settings", {
      method: "PUT", headers: { "content-type": "application/json", "x-who": person }, body: JSON.stringify(body),
    }))).status;
    for (const key of ["sessionNoteRetentionDays", "workflowQuietRunRetentionDays", "metricRetentionDays"]) {
      expect([key, await put("member", { [key]: 7 }), await put("admin-write-key", { [key]: 7 }), await put("admin", { [key]: 7 })]).toEqual([key, 403, 403, 200]);
    }
    expect(await put("admin", { sessionNoteRetentionDays: 91 })).toBe(400);
    expect((await settings.resolve(ORG)).sessionNoteRetentionDays).toBe(7);
    expect((await settings.resolve("org-b")).sessionNoteRetentionDays).toBe(30);
    expect(audited).toHaveLength(3);
  });

  it("[TC-PDCOORD-135] is the server's alone: no agent is told", () => {
    const configs = ["0", "90"].map((value) => JSON.stringify(buildAgentConfig(resolveFleetSettings([{ key: "sessionNoteRetentionDays", value }]), [])));
    expect(configs[0]).toBe(configs[1] ?? "");
    expect(configs[0]).not.toContain("sessionNote");
  });
});
