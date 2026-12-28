import { REPLACEABLE_ICON_KEYS } from "@pdmux/core";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { crc32, deflateSync } from "node:zlib";

import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/** The identity_icon tools asked of the running API, beside what the REST routes allow. */

// It starts a server and signs two people in: more than Bun's 5 seconds on a busy machine.
setDefaultTimeout(20_000);

function chunk(type: string, bytes: Buffer): Buffer {
  const block = Buffer.alloc(bytes.length + 12);
  block.writeUInt32BE(bytes.length);
  block.write(type, 4);
  bytes.copy(block, 8);
  block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
  return block;
}

/** A one-pixel PNG. */
function png(shade: number): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1);
  header.writeUInt32BE(1, 4);
  header.set([8, 6], 8);
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([0, shade, 20, 30, 255]))), chunk("IEND", Buffer.alloc(0)),
  ]);
  return "data:image/png;base64," + bytes.toString("base64");
}

let api: LiveApi;
let admin: Who;
let keys: Record<"admin" | "write" | "read" | "member", string>;

async function newKey(who: Who, tier: string): Promise<string> {
  const made = await api.ask(who, "POST", "/account/api-keys", { name: `${tier} key`, tier, scopes: [] });
  if (!made.body.key) throw new Error(`no ${tier} key: ${made.status} ${JSON.stringify(made.body)}`);
  return String(made.body.key);
}

async function rpc(key: string, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(`http://127.0.0.1:${api.port}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await response.text();
  const data = body.split("\n").find((line) => line.startsWith("data: "));
  const { result } = JSON.parse(data ? data.slice("data: ".length) : body) as { result?: Record<string, unknown> };
  if (!result) throw new Error(`MCP answered ${response.status} ${body.slice(0, 300)}`);
  return result;
}

async function tool(key: string, name: string, args: Record<string, unknown> = {}): Promise<{ failed: boolean; text: string }> {
  const result = (await rpc(key, "tools/call", { name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  return { failed: result.isError === true, text: result.content.map(({ text }) => text).join("\n") };
}

const offered = async (key: string): Promise<{ name: string; description?: string }[]> =>
  ((await rpc(key, "tools/list", {})) as { tools: { name: string; description?: string }[] }).tools;

function logged(): [string, unknown][] {
  const db = new Database(api.databaseFile, { readonly: true });
  try {
    const rows = db.query("SELECT action, metadata FROM audit_logs WHERE action LIKE 'mcp.tool.identity_icon%' ORDER BY createdAt, action").all() as { action: string; metadata: string }[];
    return rows.map((row) => [row.action, JSON.parse(row.metadata) as unknown]);
  } finally {
    db.close();
  }
}

const list = async (key: string): Promise<{ replaceable: string[]; icons: { key: string; theme: string; imageId: string }[] }> =>
  JSON.parse((await tool(key, "identity_icons_list")).text) as never;

beforeAll(async () => {
  api = await startLiveApi();
  admin = (await api.signIn(LIVE_ADMIN)).who;
  const member = (await api.signIn("member@example.test")).who;
  await api.ask(admin, "PUT", "/fleet/settings", { mcpUserTokens: true });
  await api.ask(member, "PUT", "/fleet/settings", { mcpUserTokens: true });
  // Somebody who owns a personal fleet holds the admin tier in it, and is not the server's administrator.
  const theirs = await api.ask(member, "POST", "/account/mcp-tokens", { label: "own fleet", tier: "admin", expiresInDays: 30 });
  if (!theirs.body.token) throw new Error(`no token: ${theirs.status} ${JSON.stringify(theirs.body)}`);
  keys = { admin: await newKey(admin, "admin"), write: await newKey(admin, "write"), read: await newKey(admin, "read"), member: String(theirs.body.token) };
}, 60_000);
afterAll(async () => { await api?.stop(); });

describe("MCP icon tools on a running server", () => {
  it("[TC-PDHOST-150] a server administrator's admin key reads the list, sets a picture and resets it", async () => {
    const before = await list(keys.admin);
    expect(before).toEqual({ replaceable: [...REPLACEABLE_ICON_KEYS], icons: [] });
    const told = (await offered(keys.admin)).find((each) => each.name === "identity_icon_set")!.description!;
    expect(told).toContain(`key is one of: ${REPLACEABLE_ICON_KEYS.join(", ")}.`);

    const light = await tool(keys.admin, "identity_icon_set", { key: "ubuntu", image: png(1) });
    expect(light.failed).toBe(false);
    expect(JSON.parse(light.text)).toMatchObject({ key: "ubuntu", theme: "light" });
    expect((await tool(keys.admin, "identity_icon_set", { key: "ubuntu", theme: "dark", image: png(2) })).failed).toBe(false);
    const set = await list(keys.admin);
    expect(set.icons.map((icon) => icon.theme)).toEqual(["dark", "light"]);
    // The REST route sees the same pictures.
    expect((await api.ask(admin, "GET", "/identity-icons")).body.icons).toEqual(set.icons);

    const reset = await tool(keys.admin, "identity_icon_reset", { key: "ubuntu" });
    expect(JSON.parse(reset.text)).toEqual({ key: "ubuntu", removed: ["dark", "light"] });
    expect((await list(keys.admin)).icons).toEqual([]);
    // Nothing to remove is not a change.
    expect(JSON.parse((await tool(keys.admin, "identity_icon_reset", { key: "ubuntu" })).text)).toEqual({ key: "ubuntu", removed: [] });
    expect(logged().map(([action, metadata]) => `${action} ${(metadata as { theme: string }).theme}`).sort()).toEqual([
      "mcp.tool.identity_icon_reset dark", "mcp.tool.identity_icon_reset light", "mcp.tool.identity_icon_set dark", "mcp.tool.identity_icon_set light",
    ]);
    expect(JSON.stringify(logged())).not.toContain("iVBOR");
  });

  it("[TC-PDHOST-150] refuses a bad picture and name with the REST route's error", async () => {
    for (const [name, args] of [
      ["identity_icon_set", { key: "server", image: png(1) }],
      ["identity_icon_set", { key: "ubuntu", image: "data:image/png;base64,bm90IGEgcG5n" }],
      ["identity_icon_reset", { key: "server" }],
    ] as const) {
      const answer = await tool(keys.admin, name, args);
      expect([answer.failed, answer.text.includes("IDENTITY_ICON_INVALID")], `${name} ${answer.text}`).toEqual([true, true]);
    }
    expect((await list(keys.admin)).icons).toEqual([]);
  });

  it("[TC-PDHOST-150] a lower key, and an admin key of somebody who is not the server's administrator, change nothing", async () => {
    expect((await tool(keys.admin, "identity_icon_set", { key: "vim", image: png(3) })).failed).toBe(false);
    for (const key of [keys.write, keys.read]) {
      const names = (await offered(key)).map((each) => each.name);
      expect(names).toContain("identity_icons_list");
      expect(names).not.toContain("identity_icon_set");
      expect(names).not.toContain("identity_icon_reset");
      expect((await tool(key, "identity_icon_set", { key: "vim", image: png(4) })).failed).toBe(true);
      expect((await tool(key, "identity_icon_reset", { key: "vim" })).failed).toBe(true);
    }
    for (const [name, args] of [["identity_icon_set", { key: "vim", image: png(4) }], ["identity_icon_reset", { key: "vim" }]] as const) {
      const answer = await tool(keys.member, name, args);
      expect([answer.failed, answer.text.includes("ADMIN_REQUIRED")], `${name} ${answer.text}`).toEqual([true, true]);
    }
    const kept = (await list(keys.member)).icons;
    expect(kept.map((icon) => icon.key)).toEqual(["vim"]);
    await tool(keys.admin, "identity_icon_reset", { key: "vim" });
  });
});
