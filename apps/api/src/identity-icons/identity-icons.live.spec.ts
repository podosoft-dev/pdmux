import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { crc32, deflateSync } from "node:zlib";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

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

/** A one-row PNG with a comment that must not be served again. */
function png(shade = 10, width = 1, pixels: Buffer = Buffer.from([0, shade, 20, 30, 255])): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(1, 4);
  header.set([8, 6], 8);
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("tEXt", Buffer.from("Comment\0private")),
    chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0)),
  ]);
  return "data:image/png;base64," + bytes.toString("base64");
}

let api: LiveApi;
let admin: Who;
let member: Who;

beforeAll(async () => {
  api = await startLiveApi();
  admin = (await api.signIn(LIVE_ADMIN)).who;
  member = (await api.signIn("member@example.test")).who;
});
afterAll(async () => { await api?.stop(); });

type Row = { key: string; theme: string; imageId: string };
const list = async (who: Who = admin): Promise<Row[]> => (await api.ask(who, "GET", "/identity-icons")).body.icons as Row[];
const picture = (who: Who, key: string, theme: string, imageId: string): Promise<Response> =>
  fetch(`http://127.0.0.1:${api.port}/identity-icons/${key}/${theme}/${imageId}`, { headers: who });
function sql<T>(read: (db: Database) => T): T {
  const db = new Database(api.databaseFile, { readonly: true });
  try { return read(db); } finally { db.close(); }
}
const rows = (): number => sql((db) => (db.query('SELECT COUNT(*) AS n FROM "identity_icons"').get() as { n: number }).n);

describe("pictures in place of the product's icons", () => {
  it("[TC-PDHOST-142] only a server administrator changes them, and each change is in the audit log", async () => {
    // Somebody else's own organization does not make them the server's administrator.
    const made = await api.ask(member, "POST", "/api/auth/organization/create", { name: "Theirs", slug: "theirs" });
    expect(made.status).toBe(200);
    for (const [method, body] of [["PUT", { image: png() }], ["DELETE", undefined]] as const) {
      expect((await api.ask(member, method, "/identity-icons/ubuntu/light", body)).status).toBe(403);
      expect((await api.ask({}, method, "/identity-icons/ubuntu/light", body)).status).toBe(401);
    }
    const writer = await api.ask(admin, "POST", "/account/api-keys", { name: "writer", tier: "write", scopes: [] });
    expect((await api.ask({ "x-api-key": String(writer.body.key) }, "PUT", "/identity-icons/ubuntu/light", { image: png() })).status).toBe(403);
    expect(rows()).toBe(0);

    expect((await api.ask(admin, "PUT", "/identity-icons/ubuntu/light", { image: png() })).status).toBe(200);
    expect((await api.ask(admin, "DELETE", "/identity-icons/ubuntu/light")).body).toEqual({ removed: true });
    // Nothing to remove is not a change.
    expect((await api.ask(admin, "DELETE", "/identity-icons/ubuntu/light")).body).toEqual({ removed: false });
    const logged = sql((db) => db.query("SELECT action, targetLabel, metadata FROM audit_logs WHERE action LIKE 'identity-icon.%' ORDER BY createdAt, action DESC").all()) as { action: string; targetLabel: string; metadata: string }[];
    expect(logged.map((entry): unknown[] => [entry.action, entry.targetLabel, JSON.parse(entry.metadata)])).toEqual([
      ["identity-icon.set", "ubuntu", { key: "ubuntu", theme: "light" }],
      ["identity-icon.remove", "ubuntu", { key: "ubuntu", theme: "light" }],
    ]);
  });

  it("[TC-PDHOST-143] stores only a checked, re-encoded PNG under a name the product knows", async () => {
    const refused = async (path: string, image: unknown): Promise<[number, string | null]> => {
      const answer = await api.ask(admin, "PUT", path, { image });
      return [answer.status, answer.code];
    };
    for (const path of ["server/light", "terminal/light", "ai/light", "constructor/light", "ubuntu/sepia"]) {
      expect(await refused(`/identity-icons/${path}`, png())).toEqual([400, "IDENTITY_ICON_INVALID"]);
    }
    const broken = Buffer.from(png().split(",")[1]!, "base64");
    broken[31] = broken[31]! ^ 1;
    for (const bad of [
      "data:image/svg+xml;base64," + Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64"),
      png(10, 129, Buffer.alloc(517)), png(10, 1, Buffer.alloc(500_000)), png().slice(0, -4), "data:image/png;base64," + broken.toString("base64"),
    ]) {
      expect(await refused("/identity-icons/ubuntu/light", bad)).toEqual([400, "IDENTITY_ICON_INVALID"]);
    }
    expect((await refused("/identity-icons/ubuntu/light", "data:image/png;base64," + "A".repeat(200_000)))[0]).toBe(400);
    expect((await api.ask(admin, "PUT", "/identity-icons/ubuntu/light", { image: png(), extra: 1 })).status).toBe(400);
    expect(rows()).toBe(0);

    const saved = await api.ask(admin, "PUT", "/identity-icons/ubuntu/light", { image: png() });
    const served = await picture(admin, "ubuntu", "light", String(saved.body.imageId));
    const bytes = Buffer.from(await served.arrayBuffer());
    expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(bytes.toString("latin1")).not.toContain("private");
    await api.ask(admin, "DELETE", "/identity-icons/ubuntu/light");
  });

  it("[TC-PDHOST-144] keeps the light picture and an optional dark one apart", async () => {
    const light = await api.ask(admin, "PUT", "/identity-icons/claude/light", { image: png(1) });
    expect(await list()).toEqual([{ key: "claude", theme: "light", imageId: light.body.imageId }] as Row[]);
    const dark = await api.ask(admin, "PUT", "/identity-icons/claude/dark", { image: png(200) });
    expect((await list()).map((row): unknown[] => [row.theme, row.imageId])).toEqual([["dark", dark.body.imageId], ["light", light.body.imageId]]);
    const bytes = async (theme: string, id: unknown): Promise<string> => Buffer.from(await (await picture(admin, "claude", theme, String(id))).arrayBuffer()).toString("base64");
    expect(await bytes("dark", dark.body.imageId)).not.toBe(await bytes("light", light.body.imageId));
    expect((await picture(admin, "claude", "dark", String(light.body.imageId))).status).toBe(404);
    await api.ask(admin, "DELETE", "/identity-icons/claude/dark");
    expect((await list()).map((row) => row.theme)).toEqual(["light"]);
    await api.ask(admin, "DELETE", "/identity-icons/claude/light");
    expect(await list()).toEqual([]);
  });

  it("[TC-PDHOST-145] replaces in place: repeated, parallel and failed writes leave one row for each icon and theme", async () => {
    const put = (shade: number): Promise<{ status: number; body: Record<string, unknown> }> => api.ask(admin, "PUT", "/identity-icons/vim/light", { image: png(shade) });
    for (let n = 0; n < 5; n++) expect((await put(n)).status).toBe(200);
    expect(rows()).toBe(1);
    expect((await Promise.all([5, 6, 7, 8, 9].map(put))).map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200]);
    expect(rows()).toBe(1);
    const kept = (await list())[0]!;
    for (let n = 0; n < 5; n++) expect((await api.ask(admin, "PUT", "/identity-icons/vim/light", { image: "data:image/png;base64,AAAA" })).status).toBe(400);
    expect(await list()).toEqual([kept]);
    expect((await picture(admin, "vim", "light", kept.imageId)).status).toBe(200);
    expect((await api.ask(admin, "DELETE", "/identity-icons/vim/light")).body).toEqual({ removed: true });
    expect(rows()).toBe(0);
    expect((await picture(admin, "vim", "light", kept.imageId)).status).toBe(404);
  });

  it("[TC-PDHOST-146] serves signed-in people only, under an address that changes with the picture", async () => {
    const first = String((await api.ask(admin, "PUT", "/identity-icons/git/light", { image: png(1) })).body.imageId);
    const answer = await picture(member, "git", "light", first);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("content-type")).toBe("image/png");
    expect(answer.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await list(member)).map((row) => row.imageId)).toEqual([first]);
    expect((await picture({}, "git", "light", first)).status).toBe(401);
    expect((await api.ask({}, "GET", "/identity-icons")).status).toBe(401);
    const second = String((await api.ask(admin, "PUT", "/identity-icons/git/light", { image: png(2) })).body.imageId);
    expect(second).not.toBe(first);
    expect((await picture(member, "git", "light", first)).status).toBe(404);
    expect((await picture(member, "git", "light", "not-an-id")).status).toBe(404);
    expect((await picture(member, "git", "light", second)).status).toBe(200);
    // The list names the pictures and never carries them.
    expect(JSON.stringify(await list())).not.toContain("iVBOR");
    await api.ask(admin, "DELETE", "/identity-icons/git/light");
  });
});
