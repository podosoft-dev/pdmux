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

function png(width = 1, pixels: Buffer = Buffer.from([0, 10, 20, 30, 255])): string {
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
let owner: Who;
let other: Who;

beforeAll(async () => {
  api = await startLiveApi();
  owner = (await api.signIn(LIVE_ADMIN)).who;
  other = (await api.signIn("other@example.test")).who;
});
afterAll(async () => { await api?.stop(); });

describe("Host icons", () => {
  it("[TC-PDHOST-128] only a manager can choose a preset or reset, including at registration", async () => {
    const made = await api.ask(owner, "POST", "/account/api-keys", { name: "writer", tier: "write", scopes: [] });
    expect(made.status).toBe(201);
    const writer = { "x-api-key": String(made.body.key) };
    const input = { label: "laptop", iconMode: "preset", iconKey: "server" };
    expect((await api.ask(writer, "POST", "/hosts", input)).status).toBe(403);
    const created = await api.ask(owner, "POST", "/hosts", input);
    expect(created.status).toBe(201);
    const path = "/hosts/" + created.body.id;
    expect((await api.ask(owner, "GET", path)).body).toMatchObject({ iconMode: "preset", iconKey: "server", iconImageId: null });
    expect((await api.ask(writer, "PATCH", path, { iconMode: "auto" })).status).toBe(403);
    expect((await api.ask(owner, "PATCH", path, { iconMode: "preset", iconKey: "other" })).status).toBe(400);
    expect((await api.ask(owner, "PATCH", path, { iconMode: "auto" })).body).toMatchObject({ iconMode: "auto", iconKey: null, iconImageId: null });
  });

  it("[TC-PDHOST-129] serves only the cleaned current PNG to host viewers and keeps the old one on failure", async () => {
    const upload = { iconMode: "upload", iconImage: png() };
    const created = await api.ask(owner, "POST", "/hosts", { label: "work", ...upload });
    expect(created.status).toBe(201);
    const path = "/hosts/" + created.body.id;
    const read = (who: Who, image: unknown = created.body.iconImageId) => fetch(`http://127.0.0.1:${api.port}${path}/icon/${image}`, { headers: who });
    const picture = await read(owner);
    expect(picture.status).toBe(200);
    expect(picture.headers.get("content-type")).toContain("image/png");
    expect(picture.headers.get("cache-control")).toContain("no-store");
    const data = Buffer.from(await picture.arrayBuffer());
    expect(data.toString()).not.toContain("private");
    expect((await read(other)).status).toBe(404);
    const unchanged = await api.ask(owner, "PATCH", path, { label: "build" });
    expect(unchanged.body.iconImageId).toBe(created.body.iconImageId);
    const wrongChecksum = Buffer.from(upload.iconImage.split(",")[1]!, "base64");
    wrongChecksum[31] = wrongChecksum[31]! ^ 1;
    for (const bad of [
      "data:image/svg+xml;base64,AAAA", png(129, Buffer.alloc(517)), png(1, Buffer.alloc(500_000)),
      png(1, Buffer.alloc(5, 6)), png().slice(0, -4), "data:image/png;base64," + wrongChecksum.toString("base64"),
      "data:image/png;base64," + Buffer.alloc(96 * 1024 + 1).toString("base64"),
    ]) {
      expect((await api.ask(owner, "PATCH", path, { ...upload, iconImage: bad })).status).toBe(400);
    }
    expect((await read(owner)).status).toBe(200);
    const replacement = await api.ask(owner, "PATCH", path, upload);
    expect(replacement.status).toBe(200);
    expect(replacement.body.iconImageId).not.toBe(created.body.iconImageId);
    expect((await read(owner)).status).toBe(404);
    expect((await read(owner, replacement.body.iconImageId)).status).toBe(200);
    const db = new Database(api.databaseFile, { readonly: true });
    try {
      const list = await api.ask(owner, "GET", "/hosts");
      const sent = JSON.stringify([created.body, replacement.body, list.body, db.query("SELECT * FROM audit_logs").all(), api.logs()]);
      for (const raw of [upload.iconImage, data.toString("base64")]) expect(sent).not.toContain(raw);
      expect((await api.ask(owner, "PATCH", path, { iconMode: "auto" })).status).toBe(200);
      expect(db.query('SELECT "iconImage" FROM hosts WHERE id = ?').get(String(created.body.id))).toEqual({ iconImage: null });
      await api.ask(owner, "PATCH", path, upload);
      expect((await api.ask(owner, "DELETE", path)).status).toBe(200);
      expect(db.query("SELECT id FROM hosts WHERE id = ?").get(String(created.body.id))).toBeNull();
    } finally {
      db.close();
    }
  });
});
