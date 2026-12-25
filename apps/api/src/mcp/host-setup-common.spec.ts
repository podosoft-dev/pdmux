import { beforeEach, describe, expect, it } from "bun:test";
import { HOST_SETUP_ADMIN_TOOLS, HOST_SETUP_READ_TOOLS } from "@pdmux/mcp";

import type { FleetVmTools } from "./fleet-gateway";
import { hostSetupHarness, ORG, OTHER_ORG, type HostSetupHarness } from "./testing/host-setup-harness";

const ID = "00000000-0000-4000-8000-000000000001";
const exposure = { hostname: "admin.apps.example.com", mode: "public", originScheme: "http" } as const;

/** Every new tool that names one host, with arguments its schema accepts. */
const HOST_TOOLS: Record<string, Record<string, unknown>> = {
  host_exposures: {},
  host_git_roots: {},
  host_service_create: { label: "Admin", port: 80 },
  host_service_update: { serviceId: ID, port: 81 },
  host_service_delete: { serviceId: ID },
  host_service_reorder: { serviceIds: [ID] },
  host_exposure_create: { serviceId: ID, ...exposure },
  host_exposure_update: { serviceId: ID, exposureId: ID, ...exposure },
  host_exposure_delete: { serviceId: ID, exposureId: ID },
  host_git_root_add: { path: "/srv/one" },
  host_git_root_update: { rootId: ID, enabled: false },
  host_git_root_delete: { rootId: ID },
  host_collect: { what: "heartbeat" },
  host_enrollment_revoke: { enrollmentId: ID },
  host_icon_set: { iconMode: "auto" },
  vm_link: { providerId: "p1", node: "n1", vmid: 500 },
  vm_unlink: {},
  vm_enroll: {},
};

let harness: HostSetupHarness;
let vmCalls: string[];

beforeEach(() => {
  vmCalls = [];
  const reached = async (): Promise<never> => {
    vmCalls.push("called");
    throw new Error("the VM tools were reached");
  };
  const vm: FleetVmTools = { status: reached, catalog: reached, powerPlan: reached, power: reached, createPlan: reached, create: reached, deletePlan: reached, remove: reached, link: reached, unlinkPlan: reached, unlink: reached, enrollPlan: reached, enroll: reached };
  harness = hostSetupHarness({ vm });
});

describe("MCP host settings, for every tool", () => {
  it("[TC-PDMCP-395] refuses every change below the admin tier without calling a service", async () => {
    for (const tier of ["read", "operate"] as const) {
      const setup = harness.gateway(tier).hostSetup;
      // A host that does not exist: a service that was asked would answer HOST_NOT_FOUND.
      const changes: Array<() => Promise<unknown>> = [
        () => setup.serviceCreate(ID, { label: "a", port: 1 }),
        () => setup.serviceUpdate(ID, ID, { port: 1 }),
        () => setup.serviceDeletePlan(ID, ID),
        () => setup.serviceDelete(ID, ID),
        () => setup.serviceReorder(ID, [ID]),
        () => setup.exposureCreatePlan(ID, ID, exposure),
        () => setup.exposureCreate(ID, ID, exposure, true),
        () => setup.exposureUpdatePlan(ID, ID, ID, exposure),
        () => setup.exposureUpdate(ID, ID, ID, exposure, true),
        () => setup.exposureDeletePlan(ID, ID, ID),
        () => setup.exposureDelete(ID, ID, ID),
        () => setup.gitRootAdd(ID, { path: "/a" }),
        () => setup.gitRootUpdate(ID, ID, { enabled: false }),
        () => setup.gitRootDeletePlan(ID, ID),
        () => setup.gitRootDelete(ID, ID),
        () => setup.collect(ID, "heartbeat"),
        () => setup.enrollmentRevokePlan(ID),
        () => setup.enrollmentRevoke(ID, ID),
        () => setup.hostReorder([ID]),
        () => setup.hostIconSet(ID, { iconMode: "auto" }),
        () => setup.vmLink(ID, { providerId: "p", node: "n", vmid: 500 }),
        () => setup.vmUnlinkPlan(ID),
        () => setup.vmUnlink(ID),
        () => setup.vmEnrollPlan(ID),
        () => setup.vmEnroll(ID),
      ];
      for (const change of changes) await expect(change()).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
    }
    expect(harness.audits).toEqual([]);
    expect(vmCalls).toEqual([]);
  });

  it("[TC-PDMCP-396] answers HOST_NOT_FOUND for a host outside the token's scope, and changes nothing", async () => {
    // A tool added without a row here would not be asked at all.
    expect([...Object.keys(HOST_TOOLS), "host_reorder"].sort()).toEqual([...HOST_SETUP_READ_TOOLS, ...HOST_SETUP_ADMIN_TOOLS].sort());
    await harness.connectCloudflare();
    const elsewhere = await harness.addHost("Elsewhere", OTHER_ORG);
    harness.online.add(elsewhere);
    await harness.enrollments.create(OTHER_ORG, elsewhere, null);
    const before = JSON.stringify([await harness.hostRows.find(), await harness.enrollmentRows.find()]);
    harness.provider.calls.length = 0;

    for (const [name, args] of Object.entries(HOST_TOOLS)) {
      for (const confirm of [false, true]) {
        const answer = await harness.call(name, { hostId: elsewhere, ...args, ...(confirm ? { confirm } : {}) });
        expect(`${name}: ${answer.text}`).toContain("HOST_NOT_FOUND");
      }
    }
    expect((await harness.call("host_reorder", { hostIds: [elsewhere] })).text).toContain("HOST_NOT_FOUND");

    expect(JSON.stringify([await harness.hostRows.find(), await harness.enrollmentRows.find()])).toBe(before);
    expect([harness.serviceRows, harness.rootRows, harness.exposureRows].map((rows) => rows.rows.length)).toEqual([0, 0, 0]);
    expect([harness.sent, harness.acked, harness.pushed, harness.audits, harness.provider.calls, vmCalls]).toEqual([[], [], [], [], [], []]);
  });

  it("[TC-PDMCP-398] records every change and every plan to delete, and no read", async () => {
    await harness.connectCloudflare();
    const hostId = await harness.addHost("Build 01");
    harness.online.add(hostId);
    const service = (await harness.hostServices.create(ORG, hostId, { label: "Admin", port: 80, probe: "http" })).id;
    const run = async (name: string, args: Record<string, unknown>) => {
      const answer = await harness.call(name, args);
      expect(`${name}: ${answer.failed ? answer.text : "done"}`).toBe(`${name}: done`);
      return answer;
    };

    await run("host_exposures", { hostId });
    await run("host_git_roots", { hostId });
    expect(harness.audits).toEqual([]);

    await run("host_service_update", { hostId, serviceId: service, port: 81 });
    await run("host_service_reorder", { hostId, serviceIds: [service] });
    await run("host_exposure_create", { hostId, serviceId: service, hostname: exposure.hostname, mode: "access", originScheme: "http" });
    const [made] = await harness.cloudflare.listForHost(ORG, hostId);
    const ids = { hostId, serviceId: service, exposureId: made!.id };
    await run("host_exposure_update", { ...ids, ...exposure });
    await run("host_exposure_delete", ids);
    await run("host_exposure_delete", { ...ids, confirm: true });
    await run("host_service_delete", { hostId, serviceId: service });
    await run("host_git_root_add", { hostId, path: "/srv/one" });
    const [root] = await harness.gitRoots.list(ORG, hostId);
    await run("host_git_root_update", { hostId, rootId: root!.id, enabled: false });
    await run("host_git_root_delete", { hostId, rootId: root!.id });
    await run("host_collect", { hostId, what: "heartbeat" });
    await run("host_reorder", { hostIds: [hostId] });
    await run("host_icon_set", { hostId, iconMode: "preset", iconKey: "nas" });

    expect(harness.audits.map((entry) => `${entry.tool}${entry.metadata?.dryRun === true ? " (plan)" : ""}`)).toEqual([
      "host_service_update",
      "host_service_reorder",
      "host_exposure_create",
      "host_exposure_update (plan)",
      "host_exposure_delete (plan)",
      "host_exposure_delete",
      "host_service_delete (plan)",
      "host_git_root_add",
      "host_git_root_update",
      "host_git_root_delete (plan)",
      "host_collect",
      "host_reorder",
      "host_icon_set",
    ]);
  });
});
