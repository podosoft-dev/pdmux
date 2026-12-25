import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { CREDENTIAL_ADMIN_TOOLS, CREDENTIAL_PLAN_CHANGED, createPdmuxMcpServer, type PdmuxCredentialGateway, type PdmuxFleetGateway, type PdmuxTier } from "../src/index.js";

/** The tools of stored credentials: who has them, what they pass on, and what they do without `confirm`. */

const ID = "11111111-1111-4111-8111-111111111111";
const HOST = "22222222-2222-4222-8222-222222222222";
const VALUE = "a-made-up-value-7431";

async function connect(tier: PdmuxTier = "admin", changed = false) {
  const calls: unknown[][] = [];
  let plans = 0;
  const plan = (asked: Record<string, unknown>) => async () => {
    plans += 1;
    return { willDestroy: [{ type: "host-credential", label: "box" }], reversible: true, retryWith: { ...asked, confirm: true, shown: `plan-${plans}` } };
  };
  const act = (name: string) => async (...args: unknown[]) => {
    calls.push([name, ...args]);
    if (changed) throw Object.assign(new Error("other credentials"), { code: CREDENTIAL_PLAN_CHANGED });
    return { id: ID };
  };
  const credentials: PdmuxCredentialGateway = {
    list: act("list"), onHost: act("onHost"), preview: act("preview"),
    updatePlan: plan({ credentialId: ID, targets: [] }), update: act("update"),
    deletePlan: plan({ credentialId: ID }), delete: act("delete"),
    applyPlan: plan({ credentialId: ID }), apply: act("apply"),
  };
  const gateway = {
    credentials,
    createHostPlan: plan({ label: "box" }), createHost: act("createHost"), updateHostPlan: plan({ hostId: HOST }), updateHost: act("updateHost"),
    enrollmentPlan: plan({ hostId: HOST }), enrollment: act("enrollment"), vmCreatePlan: plan({ label: "box" }), vmCreate: act("vmCreate"),
    hostSetup: { vmEnrollPlan: plan({ hostId: HOST }), vmEnroll: act("vmEnroll") },
  } as unknown as PdmuxFleetGateway;
  const server = createPdmuxMcpServer({ mode: "fleet", gateway, scopeLabel: "lab", origin: "https://pdmux.example.test", tier });
  const client = new Client({ name: "contract", version: "1.0.0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const { content, isError } = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { failed: isError === true, text: content[0]?.text ?? "" };
  };
  return { client, calls, call };
}

const CHANGES: [string, Record<string, unknown>][] = [
  ["credential_update", { credentialId: ID, targets: [{ tag: "build" }] }], ["credential_delete", { credentialId: ID }], ["credential_apply", { credentialId: ID, hostId: HOST }],
  ["host_create", { label: "box", tags: ["build"] }], ["host_update", { hostId: HOST, tags: ["build"] }], ["host_install_command", { hostId: HOST }],
  ["vm_create", { label: "box", tags: ["build"] }], ["vm_enroll", { hostId: HOST }],
];

describe("the tools of stored credentials", () => {
  it("[TC-PDMCP-470] are there for the admin tier only, name the permission, and none takes a value", async () => {
    for (const tier of ["read", "operate", "admin"] as const) {
      const { client } = await connect(tier);
      const { tools } = await client.listTools();
      expect(tools.map(({ name }) => name).filter((name) => (CREDENTIAL_ADMIN_TOOLS as readonly string[]).includes(name))).toEqual(tier === "admin" ? [...CREDENTIAL_ADMIN_TOOLS] : []);
      for (const { name, description, inputSchema } of tools.filter(({ name }) => (CREDENTIAL_ADMIN_TOOLS as readonly string[]).includes(name))) {
        expect([name, description?.includes("hosts:credentials"), Object.keys(inputSchema.properties ?? {}).includes("value")]).toEqual([name, true, false]);
      }
    }
  });

  it("[TC-PDMCP-472] a value given to credential_update is refused out loud, reaches nothing and is not repeated", async () => {
    const { call, calls } = await connect();
    for (const confirm of [false, true]) {
      for (const extra of [{ value: VALUE }, { [VALUE]: "x" }]) {
        const answer = await call("credential_update", { credentialId: ID, targets: [], ...extra, confirm });
        expect([answer.failed, answer.text.startsWith("CREDENTIAL_VALUE_PERSON_REQUIRED:"), answer.text.includes(VALUE)]).toEqual([true, true, false]);
      }
    }
    expect(calls).toEqual([]);
  });

  it("[TC-PDMCP-474] without confirm nothing is done, and with it what was shown goes along", async () => {
    const { call, calls } = await connect();
    for (const [name, args] of CHANGES) {
      const { text } = await call(name, args);
      const { pdmux, retryWith } = JSON.parse(text) as { pdmux: string; retryWith: Record<string, unknown> };
      expect([name, pdmux, calls]).toEqual([name, "dry-run", []]);
      expect([name, (await call(name, retryWith)).failed, calls.pop()?.at(-1)]).toEqual([name, false, expect.stringMatching(/^plan-/)]);
    }
  });

  it("[TC-PDMCP-474] when something else would happen by now, the new list is shown and nothing is called done", async () => {
    const { call } = await connect("admin", true);
    for (const [name, args] of CHANGES) {
      const { failed, text } = await call(name, { ...args, confirm: true, shown: "an-old-plan" });
      const said = JSON.parse(text) as { pdmux: string; confirmed: boolean; hint: string; retryWith: { shown: string } };
      expect([name, failed, said.pdmux, said.confirmed, said.retryWith.shown]).toEqual([name, false, "dry-run", false, expect.stringMatching(/^plan-/)]);
      expect(said.hint).toMatch(/^Nothing was done/);
    }
  });
});
