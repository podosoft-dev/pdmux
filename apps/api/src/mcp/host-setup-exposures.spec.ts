import { beforeEach, describe, expect, it } from "bun:test";

import { CLOUDFLARE_TOKEN, hostSetupHarness, ORG, TUNNEL_TOKEN, type HostSetupHarness } from "./testing/host-setup-harness";

const NAME = "admin.apps.example.com";

describe("MCP public hostnames", () => {
  let harness: HostSetupHarness;
  let hostId: string;
  let serviceId: string;

  beforeEach(async () => {
    harness = hostSetupHarness();
    await harness.connectCloudflare();
    hostId = await harness.addHost("Build 01");
    serviceId = (await harness.hostServices.create(ORG, hostId, { label: "Admin", port: 4173, probe: "http" })).id;
    harness.provider.calls.length = 0;
  });

  const exposures = () => harness.cloudflare.listForHost(ORG, hostId);
  const writes = () => harness.provider.calls.filter((call) => !call.startsWith("GET "));
  const create = (input: Record<string, unknown> = {}) =>
    harness.call("host_exposure_create", { hostId, serviceId, hostname: NAME, mode: "access", originScheme: "http", ...input });

  it("[TC-PDMCP-353] lists a host's public hostnames with their connector at the read tier", async () => {
    await create();
    const cloudflared = { state: "running", version: "2026.9.0", errorCode: null };
    await harness.hostRows.save({ ...(await harness.hosts.get(ORG, hostId)), lastHeartbeat: { cloudflared } as never });

    const answer = await harness.call("host_exposures", { hostId }, "read");

    expect(answer.failed).toBe(false);
    expect(answer.json).toMatchObject([{ serviceId, hostname: NAME, mode: "access", status: "protected", connector: cloudflared }]);
  });

  it("[TC-PDMCP-354] creates a hostname behind Access without confirm, as the REST route does", async () => {
    const answer = await create();

    expect(answer.json!.result).toMatchObject({ serviceId, hostname: NAME, url: `https://${NAME}`, mode: "access", originScheme: "http", status: "protected" });
    expect(await exposures()).toHaveLength(1);
    expect(harness.provider.calls.some((call) => call.startsWith("POST ") && call.endsWith("/access/apps"))).toBe(true);
  });

  it("[TC-PDMCP-355] calls no provider for a public hostname that is not confirmed", async () => {
    const asked = await create({ mode: "public" });
    expect(asked.json).toMatchObject({
      pdmux: "dry-run",
      confirmed: false,
      willDestroy: [{ type: "public-access", label: NAME }],
      retryWith: { hostId, serviceId, hostname: NAME, mode: "public", originScheme: "http", confirm: true },
    });
    expect(writes()).toEqual([]);
    expect(await exposures()).toEqual([]);

    await create();
    const [made] = await exposures();
    harness.provider.calls.length = 0;
    const change = await harness.call("host_exposure_update", { hostId, serviceId, exposureId: made!.id, hostname: NAME, mode: "public", originScheme: "http" });
    expect(change.json).toMatchObject({ pdmux: "dry-run", retryWith: { exposureId: made!.id, mode: "public", confirm: true } });
    expect(writes()).toEqual([]);
    expect((await exposures())[0]).toMatchObject({ mode: "access" });
  });

  it("[TC-PDMCP-356] makes a hostname public once confirmed", async () => {
    await create();
    const [made] = await exposures();

    const changed = await harness.call("host_exposure_update", { hostId, serviceId, exposureId: made!.id, hostname: NAME, mode: "public", originScheme: "http", confirm: true });
    expect(changed.json!.result).toMatchObject({ mode: "public", status: "public" });

    await harness.call("host_exposure_delete", { hostId, serviceId, exposureId: made!.id, confirm: true });
    const created = await create({ mode: "public", confirm: true });
    expect(created.json!.result).toMatchObject({ mode: "public", status: "public" });
  });

  it("[TC-PDMCP-357] names the DNS record, Access application and tunnel a delete takes", async () => {
    await create();
    const [made] = await exposures();
    harness.provider.calls.length = 0;

    const answer = await harness.call("host_exposure_delete", { hostId, serviceId, exposureId: made!.id });

    const items = answer.json!.willDestroy as Array<{ type: string; label?: string; note?: string }>;
    expect(items.map((item) => item.type)).toEqual(["public-hostname", "access-application", "tunnel"]);
    expect(items[0]).toMatchObject({ label: NAME });
    expect(items[0]!.note).toContain("DNS");
    expect(writes()).toEqual([]);
    expect(await exposures()).toHaveLength(1);
  });

  it("[TC-PDMCP-358] removes the DNS record, route and Access application once confirmed", async () => {
    await create();
    const [made] = await exposures();
    harness.provider.calls.length = 0;

    const answer = await harness.call("host_exposure_delete", { hostId, serviceId, exposureId: made!.id, confirm: true });

    expect(answer.failed).toBe(false);
    expect(await exposures()).toEqual([]);
    const deleted = harness.provider.calls.filter((call) => call.startsWith("DELETE ")).join("\n");
    expect(deleted).toContain("dns_records");
    expect(deleted).toContain("access/apps");
    expect(await harness.hostServices.list(ORG, hostId)).toHaveLength(1);
  });

  it("[TC-PDMCP-359] answers the REST route's codes for a name it cannot make", async () => {
    const outside = await create({ hostname: "admin.elsewhere.example.net" });
    expect(outside.text).toContain("CLOUDFLARE_HOSTNAME_INVALID");

    await create();
    for (const mode of ["access", "public"]) {
      const twice = await create({ hostname: "two.apps.example.com", mode });
      expect(twice.text).toContain("SERVICE_ALREADY_EXPOSED");
    }

    const bare = await harness.addHost("No connector");
    await harness.hostRows.save({ ...(await harness.hosts.get(ORG, bare)), connectorCapabilities: { cloudflared: false } });
    const service = await harness.hostServices.create(ORG, bare, { label: "Admin", port: 80 });
    const refused = await harness.call("host_exposure_create", { hostId: bare, serviceId: service.id, hostname: "bare.apps.example.com", mode: "access", originScheme: "http" });
    expect(refused.text).toContain("CLOUDFLARED_AGENT_REQUIRED");
  });

  it("[TC-PDMCP-360] does not reach a service or hostname through another host", async () => {
    await create();
    const [made] = await exposures();
    const other = await harness.addHost("Build 02");
    harness.provider.calls.length = 0;
    const body = { hostname: "two.apps.example.com", mode: "public", originScheme: "http" };

    const answers = [
      await harness.call("host_exposure_create", { hostId: other, serviceId, ...body }),
      await harness.call("host_exposure_create", { hostId: other, serviceId, ...body, confirm: true }),
      await harness.call("host_exposure_update", { hostId: other, serviceId, exposureId: made!.id, ...body }),
      await harness.call("host_exposure_update", { hostId: other, serviceId, exposureId: made!.id, ...body, confirm: true }),
      await harness.call("host_exposure_delete", { hostId: other, serviceId, exposureId: made!.id }),
      await harness.call("host_exposure_delete", { hostId: other, serviceId, exposureId: made!.id, confirm: true }),
    ];

    for (const answer of answers) expect(answer.text).toMatch(/HOST_SERVICE_NOT_FOUND|SERVICE_EXPOSURE_NOT_FOUND/);
    expect(harness.provider.calls).toEqual([]);
    expect((await exposures())[0]).toMatchObject({ hostname: NAME, mode: "access" });
  });

  it("[TC-PDMCP-361] puts no Cloudflare or connector token in an answer or the audit log", async () => {
    const answers = [await create({ mode: "public" }), await create()];
    const [made] = await exposures();
    const ids = { hostId, serviceId, exposureId: made!.id };
    answers.push(
      await harness.call("host_exposures", { hostId }),
      await harness.call("host_exposure_update", { ...ids, hostname: NAME, mode: "public", originScheme: "http", confirm: true }),
      await harness.call("host_exposure_delete", ids),
      await harness.call("host_exposure_delete", { ...ids, confirm: true }),
    );

    const said = answers.map((answer) => answer.text).join("\n") + JSON.stringify(harness.audits);
    expect(harness.audits.length).toBeGreaterThan(3);
    expect(said).not.toContain(CLOUDFLARE_TOKEN);
    expect(said).not.toContain(TUNNEL_TOKEN);
  });
});
