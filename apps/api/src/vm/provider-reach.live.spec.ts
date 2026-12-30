import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { createServer, type AddressInfo, type Server } from "node:net";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/** Who may have the running API connect to a VM provider inside its network. */

let api: LiveApi;
let admin: { id: string; who: Who };
let member: { id: string; who: Who };
let inside: Server;
let port: number;
/** It speaks no TLS: a connection is counted and ended, which an administrator is told as a provider out of reach. */
let connections = 0;

beforeAll(async () => {
  inside = createServer((socket) => { connections += 1; socket.on("error", () => undefined); socket.destroy(); });
  await new Promise<void>((ready) => { inside.listen(0, "127.0.0.1", ready); });
  port = (inside.address() as AddressInfo).port;
  api = await startLiveApi();
  admin = await api.signIn(LIVE_ADMIN);
  member = await api.signIn("member@example.com");
  await api.ask(admin.who, "PUT", "/fleet/settings", { mcpUserTokens: true });
}, 30_000);
afterAll(async () => { inside.close(); await api?.stop(); });

const settings = (host: string) => ({ kind: "proxmox", name: "lab", baseUrl: `https://${host}:${port}`, tokenId: "pdmux@pve!vm", tokenSecret: "for-test" });
const said = async (who: Who, method: string, path: string, body?: unknown): Promise<[number, string | null]> => {
  const { status, code } = await api.ask(who, method, path, body);
  return [status, code];
};

describe("a VM provider inside the server's network, over the running API", () => {
  it("[TC-PDVM-051] is an administrator's: a member is refused before a connection, with a session and with a key", async () => {
    for (const host of ["127.0.0.1", "localhost"]) {
      expect(await said(member.who, "POST", "/vm/providers", settings(host))).toEqual([403, "VM_PROVIDER_ADDRESS_PRIVATE"]);
    }
    // The highest tier a member may give a key: it changes no provider at all.
    const made = await api.ask(member.who, "POST", "/account/api-keys", { name: "k", tier: "write", scopes: [] });
    expect([made.status, made.code]).toEqual([201, null]);
    expect(await said({ "x-api-key": String(made.body.key) }, "POST", "/vm/providers", settings("127.0.0.1"))).toEqual([403, "API_KEY_FORBIDDEN(admin-tier)"]);
    expect(connections).toBe(0);

    const [status, code] = await said(admin.who, "POST", "/vm/providers", settings("127.0.0.1"));
    expect([status, code === "VM_PROVIDER_ADDRESS_PRIVATE", connections]).toEqual([502, false, 1]);
  });

  it("[TC-PDVM-051] is not reached through a provider stored before the rule", async () => {
    const before = connections;
    const id = "7f8f1c9e-3c5a-4a55-9a53-0d6f0c1b2a3d";
    const db = new Database(api.databaseFile);
    try {
      const config = { baseUrl: `https://127.0.0.1:${port}`, tokenId: "pdmux@pve!vm", caCertificate: null, defaults: { node: null, template: null, storage: null, pool: null, vmidMin: 500, vmidMax: 599, cores: 2, memoryMb: 2048, diskGb: null, fullClone: false }, sleepRequiresTag: null, backupBeforeSleep: null, enrollUrl: null };
      db.query(`INSERT INTO vm_providers ("id", "organizationId", "kind", "name", "config", "secret") VALUES (?, ?, 'proxmox', 'old', ?, ?)`)
        .run(id, `personal:${member.id}`, JSON.stringify(config), "");
    } finally {
      db.close();
    }
    expect(await said(member.who, "PATCH", `/vm/providers/${id}`, { baseUrl: `https://localhost:${port}`, tokenSecret: "for-test" })).toEqual([403, "VM_PROVIDER_ADDRESS_PRIVATE"]);
    expect(connections).toBe(before);
  });
});
