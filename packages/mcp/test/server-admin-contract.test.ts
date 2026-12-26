import { readFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { PDMUX_SERVER_ADMIN_TOOL_NAMES, createPdmuxMcpServer, type PdmuxFleetGateway, type PdmuxTier } from "../src/index.js";
import { fakeServerAdminGateway } from "./server-admin-fake.js";

/** What a client can send to the server administration tools, and what reaches the gateway. */

const TARGET = "11111111-1111-4111-8111-111111111111";

async function connect(tier: PdmuxTier): Promise<{ client: Client; calls: string[] }> {
  const calls: string[] = [];
  const note = <T>(name: string, value: T): Promise<T> => {
    calls.push(name);
    return Promise.resolve(value);
  };
  const server = createPdmuxMcpServer({
    mode: "fleet",
    // Only the server administration half is called here.
    gateway: fakeServerAdminGateway(note) as unknown as PdmuxFleetGateway,
    scopeLabel: "my fleet",
    origin: "https://pdmux.example.test",
    tier,
  });
  const client = new Client({ name: "contract", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, calls };
}

/** Each tool with arguments it takes, and the gateway call they must become. */
const CALLS: [string, Record<string, unknown>, string][] = [
  ["admin_users_list", { limit: 100, offset: 0, search: "a", searchField: "name", role: "admin", status: "banned", sortBy: "email", sortDirection: "asc" },
    'adminUsers:{"limit":100,"offset":0,"search":"a","searchField":"name","role":"admin","status":"banned","sortBy":"email","sortDirection":"asc"}'],
  ["admin_sessions_list", { cursor: "c", limit: 1, search: "s", userId: "u" }, 'adminSessions:{"cursor":"c","limit":1,"search":"s","userId":"u"}'],
  ["audit_logs_list", { cursor: "c", limit: 100, order: "asc", action: "a", actor: "b", target: "t" }, 'auditLogs:{"cursor":"c","limit":100,"order":"asc","action":"a","actor":"b","target":"t"}'],
  ["audit_actions_list", {}, "auditActions"],
  ["agent_auth_failures_list", {}, "agentAuthFailures"],
  ["site_settings_get", {}, "siteSettings"],
  ["site_settings_set", { settings: { name: "n", footerText: "" } }, 'siteSettingsSet:{"name":"n","footerText":""}'],
  ["notifier_config_get", {}, "notifierConfig"],
  ["notifier_config_set", { pushover: { enabled: true }, email: { recipients: ["a@example.com"] } }, 'notifierConfigSet:{"pushover":{"enabled":true},"email":{"recipients":["a@example.com"]}}'],
  ["notifier_test", {}, "notifierTest"],
  ["notifier_deliveries_list", { status: "failed", limit: 200, before: "2026-01-01T00:00:00.000Z" }, 'notifierDeliveries:{"status":"failed","limit":200,"before":"2026-01-01T00:00:00.000Z"}'],
  ["notify_targets_test", { targetId: TARGET }, `notifyTargetTest:"${TARGET}"`],
  ["auth_config_get", {}, "authConfig"],
];

/** Arguments outside a tool's limits or format. */
const REFUSED: [string, Record<string, unknown>][] = [
  ["admin_users_list", { limit: 101 }],
  ["admin_users_list", { offset: -1 }],
  ["admin_users_list", { status: "gone" }],
  ["admin_sessions_list", { limit: 0 }],
  ["audit_logs_list", { limit: 101 }],
  ["audit_logs_list", { order: "up" }],
  ["site_settings_set", {}],
  ["site_settings_set", { settings: { name: "x".repeat(4097) } }],
  ["notifier_config_set", { email: { recipients: Array.from({ length: 101 }, () => "a@example.com") } }],
  ["notifier_deliveries_list", { limit: 201 }],
  ["notify_targets_test", { targetId: "nope" }],
];

describe("server administration tools", () => {
  it("[TC-PDMCP-333] are not listed below the admin tier, and whoami says they reach the whole server", async () => {
    for (const tier of ["read", "operate"] as const) {
      const { client } = await connect(tier);
      const listed = (await client.listTools()).tools.map((tool) => tool.name);
      expect(listed.filter((name) => (PDMUX_SERVER_ADMIN_TOOL_NAMES as readonly string[]).includes(name))).toEqual([]);
    }
    const { client } = await connect("admin");
    const listed = (await client.listTools()).tools.map((tool) => tool.name);
    expect(listed).toEqual(expect.arrayContaining([...PDMUX_SERVER_ADMIN_TOOL_NAMES]));
    const who = JSON.stringify((await client.callTool({ name: "pdmux_whoami", arguments: {} })).content);
    for (const words of ["admin_*", "audit_*", "notifier_*", "agent_auth_failures_list", "site_settings_*", "auth_config_get", "server administrator"]) {
      expect(who).toContain(words);
    }
  });

  it("[TC-PDMCP-337] each hands its arguments to the gateway as sent", async () => {
    expect(CALLS.map(([name]) => name).sort()).toEqual([...PDMUX_SERVER_ADMIN_TOOL_NAMES].sort());
    for (const [name, args, expected] of CALLS) {
      const { client, calls } = await connect("admin");
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, name).toBeFalsy();
      expect(calls, name).toEqual([expected]);
    }
  });

  it("[TC-PDMCP-337] refuses arguments outside the limits before the gateway is asked", async () => {
    const { client, calls } = await connect("admin");
    for (const [name, args] of REFUSED) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, `${name} ${JSON.stringify(args).slice(0, 60)}`).toBe(true);
    }
    expect(calls).toEqual([]);
  });

  it("[TC-PDMCP-322] hands a secret key on to the gateway, null included, for it to refuse", async () => {
    const { client, calls } = await connect("admin");
    await client.callTool({ name: "notifier_config_set", arguments: { pushover: { enabled: true, token: null, userKey: "k" }, webhook: { url: null } } });
    expect(calls).toEqual(['notifierConfigSet:{"pushover":{"enabled":true,"token":null,"userKey":"k"},"webhook":{"url":null}}']);
  });

  /** They sign an AI CLI of a host in, not anybody in to this server. By name: another tool like them is to be looked at. */
  const HOST_AI_SIGN_IN = ["host_ai_sign_in_start", "host_ai_sign_in_get", "host_ai_sign_in_cancel"];

  it("[TC-PDMCP-332] include none that changes the sign-in configuration, at any tier", async () => {
    for (const tier of ["read", "operate", "admin"] as const) {
      const { client } = await connect(tier);
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names.filter((name) => /auth|oauth|smtp|sign_?in|sign_?up|social|provider/i.test(name) && !["agent_auth_failures_list", "vm_provider_catalog", "vm_provider_update", "vm_provider_delete", "vm_provider_test", ...HOST_AI_SIGN_IN].includes(name))).toEqual(
        tier === "admin" ? ["auth_config_get"] : [],
      );
    }
  });

  it("[TC-PDMCP-339] each has a place in docs/MCP.md", () => {
    const docs = readFileSync(new URL("../../../docs/MCP.md", import.meta.url), "utf8");
    expect(PDMUX_SERVER_ADMIN_TOOL_NAMES.filter((name) => !docs.includes(`\`${name}\``))).toEqual([]);
  });
});
