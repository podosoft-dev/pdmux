import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  createPdmuxMcpServer,
  HOST_SETUP_ADMIN_TOOLS,
  HOST_SETUP_READ_TOOLS,
  type PdmuxFleetGateway,
  type PdmuxHostGateway,
  type PdmuxTier,
} from "../src/index.js";

const HOST = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const PLAN = { willDestroy: [{ type: "x" }], reversible: false, retryWith: {} };
const EVERY = [...HOST_SETUP_READ_TOOLS, ...HOST_SETUP_ADMIN_TOOLS];

/** A server whose gateway only writes down what it was asked. */
async function connect(tier: PdmuxTier): Promise<{ client: Client; calls: unknown[][] }> {
  const calls: unknown[][] = [];
  const hostSetup = new Proxy({}, {
    get: (_target, name: string) => (...args: unknown[]) => {
      calls.push([name, ...args]);
      return Promise.resolve(name.endsWith("Plan") ? PLAN : { done: name });
    },
  });
  const server = createPdmuxMcpServer({ mode: "fleet", gateway: { hostSetup } as unknown as PdmuxFleetGateway, scopeLabel: "lab", origin: "https://pdmux.example.test", tier });
  const client = new Client({ name: "contract", version: "1.0.0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  return { client, calls };
}

const exposure = { hostname: "admin.apps.example.com", mode: "access", originScheme: "http" };

/** tool, what is given beside the host id, what the gateway is asked with. */
const PASSES: Array<[string, Record<string, unknown>, unknown[]]> = [
  ["host_exposures", {}, ["exposures", HOST]],
  ["host_git_roots", {}, ["gitRoots", HOST]],
  ["host_service_create", { label: "Admin", port: 80, urlTemplate: null }, ["serviceCreate", HOST, { label: "Admin", port: 80, urlTemplate: null }]],
  ["host_service_update", { serviceId: ID, port: 81 }, ["serviceUpdate", HOST, ID, { port: 81 }]],
  ["host_service_delete", { serviceId: ID }, ["serviceDeletePlan", HOST, ID]],
  ["host_service_delete", { serviceId: ID, confirm: true }, ["serviceDelete", HOST, ID]],
  ["host_service_reorder", { serviceIds: [ID, OTHER] }, ["serviceReorder", HOST, [ID, OTHER]]],
  ["host_exposure_create", { serviceId: ID, ...exposure }, ["exposureCreatePlan", HOST, ID, exposure]],
  ["host_exposure_create", { serviceId: ID, ...exposure, confirm: true }, ["exposureCreate", HOST, ID, exposure, true]],
  ["host_exposure_update", { serviceId: ID, exposureId: OTHER, ...exposure }, ["exposureUpdatePlan", HOST, ID, OTHER, exposure]],
  ["host_exposure_update", { serviceId: ID, exposureId: OTHER, ...exposure, confirm: true }, ["exposureUpdate", HOST, ID, OTHER, exposure, true]],
  ["host_exposure_delete", { serviceId: ID, exposureId: OTHER }, ["exposureDeletePlan", HOST, ID, OTHER]],
  ["host_exposure_delete", { serviceId: ID, exposureId: OTHER, confirm: true }, ["exposureDelete", HOST, ID, OTHER]],
  ["host_git_root_add", { path: "/srv/one", enabled: false }, ["gitRootAdd", HOST, { path: "/srv/one", enabled: false }]],
  ["host_git_root_update", { rootId: ID, sortOrder: 2 }, ["gitRootUpdate", HOST, ID, { sortOrder: 2 }]],
  ["host_git_root_delete", { rootId: ID }, ["gitRootDeletePlan", HOST, ID]],
  ["host_git_root_delete", { rootId: ID, confirm: true }, ["gitRootDelete", HOST, ID]],
  ["host_collect", { what: "repos" }, ["collect", HOST, "repos"]],
  ["host_enrollment_revoke", {}, ["enrollmentRevokePlan", HOST]],
  ["host_enrollment_revoke", { enrollmentId: ID, confirm: true }, ["enrollmentRevoke", HOST, ID]],
  ["host_icon_set", { iconMode: "preset", iconKey: "nas" }, ["hostIconSet", HOST, { iconMode: "preset", iconKey: "nas" }]],
  ["vm_link", { providerId: "p1", node: "n1", vmid: 500 }, ["vmLink", HOST, { providerId: "p1", node: "n1", vmid: 500 }]],
  ["vm_unlink", {}, ["vmUnlinkPlan", HOST]],
  ["vm_unlink", { confirm: true }, ["vmUnlink", HOST]],
  ["vm_enroll", {}, ["vmEnrollPlan", HOST]],
  ["vm_enroll", { confirm: true }, ["vmEnroll", HOST, undefined]],
  ["vm_enroll", { confirm: true, shown: "what-was-shown" }, ["vmEnroll", HOST, "what-was-shown"]],
];

const MALFORMED: Array<[string, Record<string, unknown>]> = [
  ["host_service_create", { hostId: HOST, label: "a", port: 0 }],
  ["host_service_create", { hostId: HOST, port: 80 }],
  ["host_service_update", { hostId: HOST, serviceId: "one" }],
  ["host_service_reorder", { hostId: HOST, serviceIds: [] }],
  ["host_exposure_create", { hostId: HOST, serviceId: ID, ...exposure, mode: "open" }],
  ["host_git_root_add", { hostId: HOST, path: "" }],
  ["host_git_root_update", { hostId: HOST, rootId: ID, sortOrder: -1 }],
  ["host_collect", { hostId: HOST, what: "everything" }],
  ["host_enrollment_revoke", { hostId: HOST, enrollmentId: "one", confirm: true }],
  ["host_reorder", { hostIds: ["one"] }],
  ["host_icon_set", { hostId: HOST, iconMode: "emoji" }],
  ["vm_link", { hostId: HOST, providerId: "p1", node: "n1", vmid: 99 }],
];

describe("the host settings tools", () => {
  it("[TC-PDMCP-400] documents every new tool with its tier and whether it asks to confirm", () => {
    const manual = readFileSync(new URL("../../../docs/MCP.md", import.meta.url), "utf8");
    const rows = manual.slice(manual.indexOf("A host's services and settings")).split("\n");

    for (const name of EVERY) {
      const tier = (HOST_SETUP_READ_TOOLS as readonly string[]).includes(name) ? "read" : "admin";
      const row = rows.find((line) => line.startsWith(`| \`${name}\` |`)) ?? "";
      const [, , said, confirm] = row.split("|").map((cell) => cell.trim());
      expect(said, name).toBe(tier);
      expect(["no", "yes", "for `public`"], name).toContain(confirm);
    }
  });

  it("[TC-PDMCP-394] lists the two reads at every tier and the changes to an admin token only", async () => {
    for (const tier of ["read", "operate", "admin"] as const) {
      const { client } = await connect(tier);
      const listed = (await client.listTools()).tools.map((tool) => tool.name);
      expect(EVERY.filter((name) => listed.includes(name)).sort()).toEqual((tier === "admin" ? [...EVERY] : [...HOST_SETUP_READ_TOOLS]).sort());
    }
    expect([...HOST_SETUP_READ_TOOLS]).toEqual(["host_exposures", "host_git_roots"]);
    expect(HOST_SETUP_ADMIN_TOOLS).toHaveLength(17);
  });

  it("[TC-PDMCP-397] offers none of them to a key of one host", async () => {
    const server = createPdmuxMcpServer({ mode: "host", gateway: {} as PdmuxHostGateway, hostLabel: "build-01", canRun: true });
    const client = new Client({ name: "contract", version: "1.0.0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);

    const listed = (await client.listTools()).tools.map((tool) => tool.name);

    expect(listed.length).toBeGreaterThan(0);
    expect(EVERY.filter((name) => listed.includes(name))).toEqual([]);
  });

  it("[TC-PDMCP-401] passes each tool's arguments to the gateway", async () => {
    const { client, calls } = await connect("admin");

    for (const [name, args, asked] of PASSES) {
      calls.length = 0;
      await client.callTool({ name, arguments: name === "host_reorder" ? args : { hostId: HOST, ...args } });
      expect(calls, name).toEqual([asked]);
    }
    calls.length = 0;
    await client.callTool({ name: "host_reorder", arguments: { hostIds: [HOST, ID] } });
    expect(calls).toEqual([["hostReorder", [HOST, ID]]]);
    expect([...new Set([...PASSES.map(([name]) => name), "host_reorder"])].sort()).toEqual([...EVERY].sort());
  });

  it("[TC-PDMCP-401] refuses malformed input before the gateway is asked", async () => {
    const { client, calls } = await connect("admin");
    const ofOneHost = PASSES.map(([name, args]) => [name, { hostId: "build-01", ...args }] as const);

    for (const [name, args] of [...ofOneHost, ...MALFORMED]) {
      const answer = (await client.callTool({ name, arguments: args })) as { isError?: boolean };
      expect(answer.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(calls).toEqual([]);
  });
});
