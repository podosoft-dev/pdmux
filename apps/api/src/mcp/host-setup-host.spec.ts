import { HOST_ICON_KEYS } from "@pdmux/core";
import { beforeEach, describe, expect, it } from "bun:test";
import { crc32, deflateSync } from "node:zlib";

import { hostSetupHarness, ORG, OTHER_ORG, type HostSetupHarness } from "./testing/host-setup-harness";

const MISSING = "00000000-0000-4000-8000-000000000999";

function chunk(type: string, bytes: Buffer): Buffer {
  const block = Buffer.alloc(bytes.length + 12);
  block.writeUInt32BE(bytes.length);
  block.write(type, 4);
  bytes.copy(block, 8);
  block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
  return block;
}

/** A one-pixel PNG with a text chunk, which the server must not keep. */
function png(width = 1): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(1, 4);
  header.set([8, 6], 8);
  const bytes = Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("tEXt", Buffer.from("Comment\0private")),
    chunk("IDAT", deflateSync(Buffer.alloc(1 + width * 4))), chunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

let harness: HostSetupHarness;
let hostId: string;

beforeEach(async () => {
  harness = hostSetupHarness();
  hostId = await harness.addHost("Build 01");
});

describe("MCP collect now", () => {
  const collect = (what: string) => harness.call("host_collect", { hostId, what });

  it("[TC-PDMCP-369] sends each target to the agent and answers as the REST route does", async () => {
    harness.online.add(hostId);

    for (const what of ["heartbeat", "remote"]) {
      expect((await collect(what)).json).toEqual({ hostId, what, ackFrames: 0 });
    }
    expect((await collect("repos")).json).toMatchObject({ hostId, what: "repos" });

    expect(harness.sent.map((entry) => entry.frame)).toEqual([
      { type: "collect", what: "heartbeat" }, { type: "collect", what: "remote" }, { type: "collect", what: "repos" },
    ]);
  });

  it("[TC-PDMCP-370] acknowledges the stored commits before it asks for repositories", async () => {
    harness.online.add(hostId);

    const answer = await collect("repos");

    expect(answer.json).toEqual({ hostId, what: "repos", ackFrames: 3 });
    expect(harness.acked).toEqual([`${hostId} after 0`]);
  });

  it("[TC-PDMCP-371] says an offline host is offline and sends nothing", async () => {
    const answer = await collect("repos");

    expect(answer.text).toContain("HOST_OFFLINE");
    expect(harness.sent).toEqual([]);
    expect(harness.acked).toEqual([]);
  });
});

describe("MCP host order", () => {
  let second: string;

  beforeEach(async () => {
    second = await harness.addHost("Build 02");
  });

  const order = async () => (await harness.hosts.list(ORG)).map((host) => host.label);

  it("[TC-PDMCP-373] lists the hosts in the order given", async () => {
    const answer = await harness.call("host_reorder", { hostIds: [second, hostId] });

    expect(answer.failed).toBe(false);
    const listed = await harness.call("hosts_list", {}, "read");
    expect(listed.text.indexOf("Build 02")).toBeLessThan(listed.text.indexOf("Build 01"));
    expect(await order()).toEqual(["Build 02", "Build 01"]);
  });

  it("[TC-PDMCP-374] changes no order when an id is outside the token's scope", async () => {
    await harness.call("host_reorder", { hostIds: [second, hostId] });
    const elsewhere = await harness.addHost("Elsewhere", OTHER_ORG);

    for (const stranger of [elsewhere, MISSING]) {
      const answer = await harness.call("host_reorder", { hostIds: [hostId, second, stranger] });
      expect(answer.text).toContain("HOST_NOT_FOUND");
    }
    expect(await order()).toEqual(["Build 02", "Build 01"]);
  });

  it("[TC-PDMCP-375] refuses an empty list, something that is not an id, and too many ids", async () => {
    for (const hostIds of [[], ["build-01"], Array.from({ length: 501 }, () => MISSING)]) {
      expect((await harness.call("host_reorder", { hostIds })).failed).toBe(true);
    }
    expect(harness.audits).toEqual([]);
  });
});

describe("MCP enrollment revoke", () => {
  const revoke = (more: Record<string, unknown> = {}) => harness.call("host_enrollment_revoke", { hostId, ...more });
  const newCode = () => harness.enrollments.create(ORG, hostId, "user-1");
  const state = async (id: string) => (await harness.enrollmentRows.findOne({ where: { id } }))!;

  it("[TC-PDMCP-376] names the live code and when it ends, and revokes nothing", async () => {
    const code = await newCode();

    const answer = await revoke();

    expect(answer.json).toMatchObject({
      pdmux: "dry-run",
      willDestroy: [{ type: "enrollment-code", id: code.id }],
      retryWith: { hostId, enrollmentId: code.id, confirm: true },
    });
    expect(answer.text).toContain(new Date(code.expiresAt).toISOString());
    expect(answer.text).not.toContain(code.code);
    expect((await state(code.id)).revokedAt).toBeNull();
  });

  it("[TC-PDMCP-377] revokes the confirmed code so that it cannot be redeemed", async () => {
    const code = await newCode();

    const answer = await revoke({ enrollmentId: code.id, confirm: true });

    expect(answer.json).toMatchObject({ result: { revoked: true, enrollmentId: code.id } });
    expect((await state(code.id)).revokedAt).not.toBeNull();
    await expect(harness.enrollments.redeem(code.code, null)).rejects.toThrow();
  });

  it("[TC-PDMCP-378] leaves a code that was made after the person was asked", async () => {
    const shown = await newCode();
    await revoke();
    const later = await newCode();

    await revoke({ enrollmentId: shown.id, confirm: true });

    expect((await state(later.id)).revokedAt).toBeNull();
  });

  it("[TC-PDMCP-379] changes nothing without a code that can be used, or without its id", async () => {
    const none = await revoke();
    expect(none.json).toMatchObject({ result: { revoked: false } });

    const code = await newCode();
    const unnamed = await revoke({ confirm: true });
    expect(unnamed.json).toMatchObject({ pdmux: "dry-run", retryWith: { enrollmentId: code.id } });
    expect((await state(code.id)).revokedAt).toBeNull();

    await harness.enrollmentRows.save({ ...(await state(code.id)), expiresAt: new Date(Date.now() - 1_000) });
    const expired = await revoke();
    expect(expired.json).toMatchObject({ result: { revoked: false } });
    expect((await state(code.id)).revokedAt).toBeNull();
  });

  it("[TC-PDMCP-380] does not reach a code through another host", async () => {
    const code = await newCode();
    const other = await harness.addHost("Build 02");

    const answer = await harness.call("host_enrollment_revoke", { hostId: other, enrollmentId: code.id, confirm: true });

    expect(answer.text).toContain("ENROLLMENT_NOT_FOUND");
    expect((await state(code.id)).revokedAt).toBeNull();
  });
});

describe("MCP host icon", () => {
  const set = (input: Record<string, unknown>) => harness.call("host_icon_set", { hostId, ...input });
  const stored = () => harness.hosts.get(ORG, hostId);

  it("[TC-PDMCP-381] sets a preset or the automatic icon and answers the mode and key only", async () => {
    const preset = await set({ iconMode: "preset", iconKey: "nas" });
    expect(preset.json).toEqual({ hostId, label: "Build 01", iconMode: "preset", iconKey: "nas" });
    expect(await stored()).toMatchObject({ iconMode: "preset", iconKey: "nas" });

    // A caller can only pick a key it is told about.
    const listed = await (await harness.client("admin")).listTools();
    const told = listed.tools.find((tool) => tool.name === "host_icon_set")!.description!;
    for (const key of HOST_ICON_KEYS) expect(told).toContain(key);

    const auto = await set({ iconMode: "auto" });
    expect(auto.json).toEqual({ hostId, label: "Build 01", iconMode: "auto", iconKey: null });
  });

  it("[TC-PDMCP-382] cleans an uploaded PNG as the REST route does and never says its bytes", async () => {
    const image = png();
    // What is written: the service takes the bytes off the object it returns afterwards.
    let kept = "";
    const save = harness.hostRows.save.bind(harness.hostRows);
    harness.hostRows.save = (async (row: { iconImage?: string }) => {
      kept = row.iconImage ?? kept;
      return save(row as never);
    }) as typeof save;

    const answer = await set({ iconMode: "upload", iconImage: image });

    expect(answer.json).toMatchObject({ iconMode: "upload" });
    expect(kept.length).toBeGreaterThan(0);
    expect(Buffer.from(kept, "base64").toString("latin1")).not.toContain("private");
    const said = answer.text + JSON.stringify(harness.audits);
    expect(said).not.toContain(kept);
    expect(said).not.toContain(image.split(",")[1]!);
  });

  it("[TC-PDMCP-383] refuses an unknown key, an image too big and one that is no PNG", async () => {
    for (const input of [
      { iconMode: "preset", iconKey: "toaster" },
      { iconMode: "upload", iconImage: png(129) },
      { iconMode: "upload", iconImage: "data:image/png;base64,bm90IGEgcG5n" },
    ]) {
      expect((await set(input)).text).toContain("HOST_ICON_INVALID");
    }
    expect((await stored()).iconKey ?? null).toBeNull();
  });

  it("[TC-PDMCP-384] does not let an operate token change an icon", async () => {
    const direct = await harness.call("host_icon_set", { hostId, iconMode: "preset", iconKey: "nas" }, "operate");
    expect(direct.failed).toBe(true);

    await harness.call("host_update", { hostId, label: "Renamed", iconMode: "preset", iconKey: "nas" }, "operate");

    expect(await stored()).toMatchObject({ label: "Renamed" });
    expect((await stored()).iconKey ?? null).toBeNull();
    await expect(harness.gateway("operate").hostSetup.hostIconSet(hostId, { iconMode: "preset", iconKey: "nas" })).rejects.toThrow();
  });
});
