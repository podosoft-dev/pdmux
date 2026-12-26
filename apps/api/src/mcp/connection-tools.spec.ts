import { beforeEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPdmuxMcpServer, type PdmuxTier } from "@pdmux/mcp";

import { AppException } from "../common/app-exception";
import type { VmProvider } from "../vm/vm-provider.entity";
import { ORG, OTHER_ORG, providerInput, vmHarness, type VmHarness, addHost } from "../vm/testing/vm-harness";
import { VmProviderTools } from "../vm/vm-provider-mcp";
import { ApiFleetGateway } from "./fleet-gateway";
import { hostSetupHarness, identity } from "./testing/host-setup-harness";
import { withPublicToolErrors } from "./tool-errors";

/** The VM provider tools over the real provider service, and the Cloudflare tools where a service is exposed. */

const AWAY = "https://elsewhere.example.test:8006";
const SECRET = "provider-secret-for-test";

type AuditEntry = { tool: string; metadata?: Record<string, unknown> };

let vm: VmHarness;
let audits: AuditEntry[];
let providerId: string;
/** Whether the person of the key may still manage the fleet. */
let manages = true;

async function call(name: string, args: Record<string, unknown>, tier: PdmuxTier = "admin", organizationId = ORG, deps: Record<string, unknown> = {}) {
  const gateway = new ApiFleetGateway(identity(tier, organizationId), {
    vmProviders: new VmProviderTools(vm.providers),
    admin: {
      assertMayManageFleet: async () => {
        if (!manages) throw new AppException("FLEET_ADMIN_REQUIRED", "Fleet administrator access is required", 403);
      },
    },
    audit: (entry: AuditEntry) => audits.push(entry),
    ...deps,
  } as never);
  const server = createPdmuxMcpServer({ mode: "fleet", gateway: withPublicToolErrors(gateway), scopeLabel: "lab", origin: "https://pdmux.example.test", tier });
  const client = new Client({ name: "test", version: "1" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { failed: result.isError === true, text: result.content.map((part) => part.text).join("\n") };
}

const stored = () => vm.providerRows.rows[0] as unknown as VmProvider;

beforeEach(async () => {
  process.env.BETTER_AUTH_SECRET = "connection-tools-test-secret-of-at-least-32-characters";
  vm = vmHarness();
  audits = [];
  manages = true;
  providerId = (await vm.providers.create(ORG, providerInput(), true)).id;
  vm.factorySecrets.length = 0;
});

describe("vm_provider_* tools", () => {
  const unsecret = (text: string): void => {
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(stored()?.secret ?? SECRET);
    expect(text).not.toContain("settingsKey");
    expect(text).not.toMatch(/[0-9a-f]{64}/i);
  };

  it("[TC-PDMCP-573] changes and tests a provider and answers nothing secret", async () => {
    const changed = await call("vm_provider_update", { providerId, name: "lab-2", defaultCores: 4 });
    expect(changed.failed).toBe(false);
    expect(JSON.parse(changed.text)).toMatchObject({ name: "lab-2", defaults: { cores: 4, node: "n1" }, confirmed: true });
    unsecret(changed.text);

    const tested = await call("vm_provider_test", { providerId });
    expect(JSON.parse(tested.text)).toMatchObject({ name: "lab-2", lastErrorCode: null });
    unsecret(tested.text);
    expect(audits.map((entry) => entry.tool)).toEqual(["vm_provider_update", "vm_provider_test"]);
    unsecret(JSON.stringify(audits));
  });

  it("[TC-PDMCP-573] leaves a provider unconfirmed when a key changes its template", async () => {
    const changed = await call("vm_provider_update", { providerId, defaultTemplateNode: "n1", defaultTemplateVmid: 9002 });
    expect(JSON.parse(changed.text)).toMatchObject({ confirmed: false });
  });

  it("[TC-PDMCP-573] deletes only when confirmed, and not while a machine is linked", async () => {
    const plan = await call("vm_provider_delete", { providerId });
    expect(JSON.parse(plan.text)).toMatchObject({ pdmux: "dry-run", reversible: false, retryWith: { providerId, confirm: true } });
    unsecret(plan.text);
    expect(vm.providerRows.rows).toHaveLength(1);

    const host = await addHost(vm, "box");
    vm.driver.add(500, "running", { tags: [] });
    await vm.machines.link(ORG, host.id, { providerId, node: "n1", vmid: 500 });
    for (const confirm of [false, true]) {
      expect((await call("vm_provider_delete", { providerId, confirm })).text).toContain("VM_PROVIDER_IN_USE");
    }
    expect(vm.providerRows.rows).toHaveLength(1);

    await vm.machines.unlink(ORG, host.id);
    const done = await call("vm_provider_delete", { providerId, confirm: true });
    expect(done.failed).toBe(false);
    unsecret(done.text);
    expect(vm.providerRows.rows).toHaveLength(0);
    expect(audits.map((entry) => entry.metadata?.confirmed)).toEqual([false, true]);
  });

  it("[TC-PDMCP-573] refuses a lower tier, a person who no longer manages, another organization and an unknown id", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["vm_provider_update", { providerId, name: "taken-over" }],
      ["vm_provider_delete", { providerId, confirm: true }],
      ["vm_provider_test", { providerId }],
    ];
    for (const [name, args] of calls) {
      for (const tier of ["read", "operate"] as const) expect((await call(name, args, tier)).failed).toBe(true);
      expect((await call(name, args, "admin", OTHER_ORG)).text).toContain("VM_PROVIDER_NOT_FOUND");
      expect((await call(name, { ...args, providerId: "00000000-0000-4000-8000-000000000000" })).text).toContain("VM_PROVIDER_NOT_FOUND");
      manages = false;
      expect((await call(name, args)).text).toContain("FLEET_ADMIN_REQUIRED");
      manages = true;
    }
    expect(vm.providerRows.rows.map((row) => row.name)).toEqual(["lab"]);
    expect(vm.factorySecrets).toEqual([]);
  });

  it("[TC-PDMCP-574] never sends the stored secret to another address, and points to secret_request", async () => {
    const refused = await call("vm_provider_update", { providerId, baseUrl: AWAY });
    expect(refused.failed).toBe(true);
    expect(refused.text).toContain("VM_PROVIDER_SECRET_REQUIRED");
    expect(refused.text).toContain("secret_request");
    expect(vm.factorySecrets).toEqual([]);
    expect(stored().config.baseUrl).toBe("https://pve.example.test:8006");
  });

  it("[TC-PDMCP-574] takes no secret, and repeats none that it is given", async () => {
    for (const extra of [{ tokenSecret: "typed-by-a-model" }, { "typed-by-a-model": true }, { confirms: "0".repeat(64) }]) {
      const refused = await call("vm_provider_update", { providerId, baseUrl: AWAY, ...extra });
      expect(refused.failed).toBe(true);
      expect(refused.text).toContain("secret_request");
      expect(refused.text).not.toContain("typed-by-a-model");
    }
    expect(vm.factorySecrets).toEqual([]);
    expect(stored().config.baseUrl).toBe("https://pve.example.test:8006");
    expect(audits).toEqual([]);
  });
});

describe("cloudflare_disconnect with an exposed service", () => {
  it("[TC-PDMCP-575] is refused while a service uses the connection, and names the tunnels afterwards", async () => {
    const h = hostSetupHarness();
    const hostId = await h.addHost("web");
    await h.connectCloudflare();
    const service = await h.hostServices.create(ORG, hostId, { label: "Admin", port: 4173 } as never);
    const exposure = await h.cloudflare.createExposure(ORG, hostId, service.id, { hostname: "admin.apps.example.com", mode: "access", originScheme: "http" } as never);
    const deps = { cloudflareConnection: h.cloudflare };

    for (const confirm of [false, true]) {
      expect((await call("cloudflare_disconnect", { confirm }, "admin", ORG, deps)).text).toContain("CLOUDFLARE_IN_USE");
    }
    await h.cloudflare.removeExposure(ORG, hostId, service.id, exposure.id);
    // A tunnel the provider would not delete is left with nothing that uses it: what a disconnection removes.
    h.provider.fail = (method, path) => (method === "POST" && path.endsWith("/access/apps")) || (method === "DELETE" && path.includes("/cfd_tunnel/"));
    await expect(h.cloudflare.createExposure(ORG, hostId, service.id, { hostname: "again.apps.example.com", mode: "access", originScheme: "http" } as never)).rejects.toThrow();
    h.provider.fail = null;
    const plan = await call("cloudflare_disconnect", {}, "admin", ORG, deps);
    expect(plan.failed).toBe(false);
    expect(await h.cloudflare.get(ORG)).not.toBeNull();
    expect((JSON.parse(plan.text) as { willDestroy: unknown[] }).willDestroy).toContainEqual({ type: "tunnel", count: 1, note: "the hosts' tunnels are deleted at Cloudflare" });
    expect((await call("cloudflare_disconnect", { confirm: true }, "admin", ORG, deps)).failed).toBe(false);
    expect(await h.cloudflare.get(ORG)).toBeNull();
  });
});
