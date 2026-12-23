import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import "reflect-metadata";

import { buildAgentConfig } from "../agents/agent-config.service";
import { AppException } from "../common/app-exception";
import { ServiceRegistry, type AppContext } from "../core/services";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { FakeRepository } from "../testing/fake-repository";
import type { FleetSetting } from "./fleet-setting.entity";
import { resolveFleetSettings } from "./fleet-settings";
import { FleetSettingsService } from "./fleet-settings.service";

const ORG = "org-a";

describe("how many workflow runs one owner may have at once is an organization's setting", () => {
  it("[TC-PDAUTO-736] is 5 without a stored value or with one that is no number, and held to 1 to 50", () => {
    expect(resolveFleetSettings([]).workflowRunsPerOwner).toBe(5);
    const stored = (value: string): number => resolveFleetSettings([{ key: "workflowRunsPerOwner", value }]).workflowRunsPerOwner;
    expect(["1", "12", "50", "0", "51", "many"].map(stored)).toEqual([1, 12, 50, 1, 50, 5]);
  });

  it("[TC-PDAUTO-740] is changed by an administrator who is signed in, in whole numbers from 1 to 50, and for that organization alone", async () => {
    const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
    const audited: string[] = [];
    const session = { activeOrganizationId: ORG };
    const as: Record<string, unknown> = {
      member: { user: { id: "u1", role: "user" }, session },
      admin: { user: { id: "u2", role: "admin" }, session },
      "admin-write-key": { user: { id: "u2", role: "admin" }, session, apiKey: { keyId: "k", tier: "write" } },
    };
    const services = new ServiceRegistry();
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
    const put = async (person: string, workflowRunsPerOwner: unknown): Promise<number> => (await app.handle(new Request("http://pdmux.test/fleet/settings", {
      method: "PUT", headers: { "content-type": "application/json", "x-who": person }, body: JSON.stringify({ workflowRunsPerOwner }),
    }))).status;
    expect([await put("member", 9), await put("admin-write-key", 9)]).toEqual([403, 403]);
    for (const refused of [0, 51, -1, 2.5, "9"]) expect([refused, await put("admin", refused)]).toEqual([refused, 400]);
    expect((await settings.resolve(ORG)).workflowRunsPerOwner).toBe(5);
    expect(audited).toEqual([]);
    for (const taken of [1, 50, 9]) expect([taken, await put("admin", taken)]).toEqual([taken, 200]);
    expect([(await settings.resolve(ORG)).workflowRunsPerOwner, (await settings.resolve("org-b")).workflowRunsPerOwner]).toEqual([9, 5]);
    expect(audited).toHaveLength(3);
  });

  it("[TC-PDAUTO-740] is the server's alone: no agent is told", () => {
    const config = (value: string): string => JSON.stringify(buildAgentConfig(resolveFleetSettings([{ key: "workflowRunsPerOwner", value }]), []));
    expect(config("1")).toBe(config("50"));
    expect(config("50")).not.toContain("workflowRunsPerOwner");
  });
});
