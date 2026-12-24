import { beforeEach, describe, expect, it } from "bun:test";

import { CLOUDFLARE_TOKEN, hostSetupHarness, ORG, type HostSetupHarness } from "./testing/host-setup-harness";

describe("MCP host services", () => {
  let harness: HostSetupHarness;
  let hostId: string;

  beforeEach(async () => {
    harness = hostSetupHarness();
    hostId = await harness.addHost("Build 01");
  });

  const services = () => harness.hostServices.list(ORG, hostId);
  const create = (input: Record<string, unknown>) => harness.call("host_service_create", { hostId, ...input });

  it("[TC-PDMCP-346] creates a service with the REST defaults and sends the host its config", async () => {
    const answer = await create({ label: "Admin", port: 4173 });

    expect(answer.failed).toBe(false);
    const [stored] = await services();
    expect(stored).toMatchObject({ label: "Admin", port: 4173, probe: "tcp", path: "/", urlTemplate: null, enabled: true });
    expect(answer.json).toMatchObject({ id: stored!.id, label: "Admin", port: 4173 });
    expect(harness.pushed).toEqual([`services ${hostId}`]);
  });

  it("[TC-PDMCP-347] changes only the given fields, and null clears the URL template", async () => {
    await create({ label: "Admin", port: 4173, path: "/status", urlTemplate: "http://{host}:{port}" });
    const [made] = await services();

    await harness.call("host_service_update", { hostId, serviceId: made!.id, port: 4174 });
    expect((await services())[0]).toMatchObject({ label: "Admin", port: 4174, path: "/status", urlTemplate: "http://{host}:{port}" });

    await harness.call("host_service_update", { hostId, serviceId: made!.id, urlTemplate: null });
    expect((await services())[0]).toMatchObject({ port: 4174, urlTemplate: null });
    expect(harness.pushed).toHaveLength(3);
  });

  it("[TC-PDMCP-348] refuses what the REST route refuses", async () => {
    await create({ label: "Admin", port: 4173 });

    for (const [input, code] of [
      [{ label: "Other", port: 70_000 }, null],
      [{ label: "", port: 80 }, null],
      [{ label: "   ", port: 80 }, "VALIDATION_ERROR"],
      [{ label: "Admin", port: 80 }, "HOST_SERVICE_LABEL_TAKEN"],
    ] as const) {
      const answer = await create(input);
      expect(answer.failed).toBe(true);
      if (code) expect(answer.text).toContain(code);
    }
    expect(await services()).toHaveLength(1);
  });

  it("[TC-PDMCP-349] does not reach a service through another host", async () => {
    await create({ label: "Admin", port: 4173 });
    const [made] = await services();
    const other = await harness.addHost("Build 02");

    for (const [name, more] of [["host_service_update", { port: 1 }], ["host_service_delete", { confirm: true }], ["host_service_delete", {}]] as const) {
      const answer = await harness.call(name, { hostId: other, serviceId: made!.id, ...more });
      expect(answer.text).toContain("HOST_SERVICE_NOT_FOUND");
    }
    expect((await services())[0]).toMatchObject({ port: 4173 });
  });

  it("[TC-PDMCP-350] says which public hostname a delete takes with it, and deletes nothing", async () => {
    await harness.connectCloudflare();
    await create({ label: "Admin", port: 4173, probe: "http" });
    const [made] = await services();
    await harness.call("host_exposure_create", { hostId, serviceId: made!.id, hostname: "admin.apps.example.com", mode: "access", originScheme: "http" });
    harness.provider.calls.length = 0;

    const answer = await harness.call("host_service_delete", { hostId, serviceId: made!.id });

    expect(answer.json).toMatchObject({ pdmux: "dry-run", confirmed: false, retryWith: { hostId, serviceId: made!.id, confirm: true } });
    const gone = (answer.json!.willDestroy as Array<{ type: string; label?: string }>).map((item) => [item.type, item.label]);
    expect(gone).toContainEqual(["host-service", "Admin"]);
    expect(gone).toContainEqual(["public-hostname", "admin.apps.example.com"]);
    expect(await services()).toHaveLength(1);
    expect(harness.provider.calls.filter((call) => !call.startsWith("GET "))).toEqual([]);
    expect(answer.text).not.toContain(CLOUDFLARE_TOKEN);
  });

  it("[TC-PDMCP-351] removes the public hostname first, and keeps the service when that fails", async () => {
    await harness.connectCloudflare();
    await create({ label: "Admin", port: 4173, probe: "http" });
    const [made] = await services();
    await harness.call("host_exposure_create", { hostId, serviceId: made!.id, hostname: "admin.apps.example.com", mode: "access", originScheme: "http" });

    harness.provider.fail = (method) => method === "DELETE";
    const failed = await harness.call("host_service_delete", { hostId, serviceId: made!.id, confirm: true });
    expect(failed.failed).toBe(true);
    expect(await services()).toHaveLength(1);

    harness.provider.fail = null;
    harness.provider.calls.length = 0;
    const removed = await harness.call("host_service_delete", { hostId, serviceId: made!.id, confirm: true });
    expect(removed.failed).toBe(false);
    expect(harness.provider.calls.some((call) => call.startsWith("DELETE ") && call.includes("dns_records"))).toBe(true);
    expect(await harness.cloudflare.listForHost(ORG, hostId)).toEqual([]);
    expect(await services()).toEqual([]);
  });

  it("[TC-PDMCP-352] orders services, and leaves the order alone when an id is not the host's", async () => {
    await create({ label: "One", port: 1 });
    await create({ label: "Two", port: 2 });
    const [one, two] = await services();

    await harness.call("host_service_reorder", { hostId, serviceIds: [two!.id, one!.id] });
    expect((await services()).map((service) => service.label)).toEqual(["Two", "One"]);

    const answer = await harness.call("host_service_reorder", { hostId, serviceIds: [one!.id, "00000000-0000-4000-8000-000000000999"] });
    expect(answer.failed).toBe(true);
    expect((await services()).map((service) => service.label)).toEqual(["Two", "One"]);
  });
});
