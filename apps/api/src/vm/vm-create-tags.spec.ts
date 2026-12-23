import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import "reflect-metadata";

import { AppException } from "../common/app-exception";
import { ServiceRegistry, type AppContext } from "../core/services";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { ORG, providerInput, vmHarness, type VmHarness } from "./testing/vm-harness";
import { VmFleetTools } from "./vm-mcp";
import { vmHttpPlugin } from "./vm.http";
import { VM } from "./vm.module-key";

/** The tags a new machine's host is given, through the route and the MCP tools, over the real create. */
const admin = { user: { id: "u-admin", name: "Admin", role: "admin" }, session: { activeOrganizationId: ORG } };

async function server(): Promise<{ harness: VmHarness; create: (more: Record<string, unknown>) => Promise<{ status: number; body: { hostId: string } }> }> {
  const harness = vmHarness();
  const providerId = (await harness.providers.create(ORG, providerInput())).id;
  const services = new ServiceRegistry();
  services.register(PDMUX, {
    auth: { requireSession: async () => admin },
    database: { assertReady: () => undefined },
    audit: { recordRequest: async () => undefined },
  } as unknown as PdmuxServices);
  const { providers, machines, operations, lifecycle } = harness;
  services.register(VM, { providers, machines, operations, lifecycle });
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (!(error instanceof AppException)) return undefined;
      set.status = error.statusCode;
      return { error: { code: error.code } };
    })
    .use(vmHttpPlugin({ services } as AppContext));
  return {
    harness,
    create: async (more) => {
      const response = await app.handle(new Request("http://pdmux.test/vm/machines", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ providerId, label: "Build box", idempotencyKey: "create-key-1", ...more }),
      }));
      return { status: response.status, body: await response.json() as { hostId: string } };
    },
  };
}

const tagsOf = async (harness: VmHarness, hostId: string): Promise<string[]> => (await harness.hosts.get(ORG, hostId)).tags;

describe("the tags of a new machine's host", () => {
  it("[TC-PDVM-043] are saved on the host, and the machine at the provider keeps the tags it always gets", async () => {
    const { harness, create } = await server();
    const made = await create({ tags: ["worker", "gpu-a100"] });
    expect(made.status).toBe(202);
    await harness.operations.settled();
    expect(await tagsOf(harness, made.body.hostId)).toEqual(["worker", "gpu-a100"]);
    expect(harness.driver.configured.flatMap((entry) => entry.settings.tags ?? [])).toEqual(["pdmux"]);
    expect((await harness.machineRows.find()).map((row) => row.tags)).toEqual([["pdmux"]]);
  });

  it("[TC-PDVM-044] with a space, too long or too many are refused before the provider is asked anything", async () => {
    const { harness, create } = await server();
    const before = [...harness.driver.calls];
    const many = (count: number): string[] => Array.from({ length: count }, (_, index) => `t${index}`);
    for (const tags of [["two words"], [" worker"], ["tab\there"], [""], ["x".repeat(33)], many(33), "worker", [7]]) {
      expect([tags, (await create({ tags })).status]).toEqual([tags, 400]);
    }
    expect(harness.driver.calls).toEqual(before);
    expect(await harness.hostRows.find()).toEqual([]);
    const most = [...many(31), "x".repeat(32)];
    const made = await create({ tags: most });
    expect(made.status).toBe(202);
    expect(await tagsOf(harness, made.body.hostId)).toEqual(most);
    await harness.operations.settled();
  });

  it("[TC-PDVM-045] stay those of the first request when it is sent again with the same key", async () => {
    const { harness, create } = await server();
    const first = await create({ tags: ["worker"] });
    const again = await create({ tags: ["other"] });
    expect([again.status, again.body.hostId]).toEqual([202, first.body.hostId]);
    expect(await tagsOf(harness, first.body.hostId)).toEqual(["worker"]);
    expect(await harness.hostRows.find()).toHaveLength(1);
    await harness.operations.settled();
  });

  it("[TC-PDVM-046] are none when left out, and an MCP client sets them too", async () => {
    const { harness, create } = await server();
    expect(await tagsOf(harness, (await create({})).body.hostId)).toEqual([]);
    expect(await tagsOf(harness, (await create({ tags: null, label: "Second", idempotencyKey: "create-key-2" })).body.hostId)).toEqual([]);
    const { providers, machines, operations, lifecycle } = harness;
    const tools = new VmFleetTools({ providers, machines, operations, lifecycle }, harness.hosts);
    const actor = { id: "u-admin", name: "MCP" };
    const tagged = await tools.create(ORG, { label: "Third", tags: ["worker"], idempotencyKey: "create-key-3" }, actor);
    expect(await tagsOf(harness, tagged.hostId)).toEqual(["worker"]);
    const plain = await tools.create(ORG, { label: "Fourth", idempotencyKey: "create-key-4" }, actor);
    expect(await tagsOf(harness, plain.hostId)).toEqual([]);
    await harness.operations.settled();
  });
});
