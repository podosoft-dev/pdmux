import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DataSource, QueryRunner } from "typeorm";
import { createAppDataSource } from "../database/app-data-source";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { HostVm } from "../vm/host-vm.entity";
import { providerInput } from "../vm/testing/vm-harness";
import { VmProvider } from "../vm/vm-provider.entity";
import { certificateFingerprint } from "../vm/vm-providers.service";
import { itemBench, itemCases, PROVIDER, TELEGRAM, type ItemBench } from "./secret-items.fixture";
import { SecretRequest } from "./secret-request.entity";

let db: DataSource;
let at: ItemBench;
beforeEach(async () => {
  db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: ":memory:", entities: [HostVm, SecretRequest, VmProvider], synchronize: true });
  await db.initialize();
  await new InitNotifyTargets1792200000000().up({ connection: db, query: (sql: string) => db.query(sql) } as unknown as QueryRunner);
  at = itemBench(db);
});
afterEach(async () => { await db.destroy(); });

const LEAK = "tk_sent-along-9f";
/** A refusal's code, after making sure that it does not repeat what was sent. */
async function refusal(work: Promise<unknown>): Promise<string> {
  const error = await work.then(() => null, (caught: unknown) => caught) as { code?: string; message?: string; details?: unknown } | null;
  expect(JSON.stringify([error?.message, error?.details]) ?? "").not.toContain(LEAK);
  return error?.code ?? "ok";
}

describe("secrets of notification targets and VM providers on SQLite", () => {
  itemCases(() => at);

  it("[TC-PDMCP-550] takes no secret and nothing it does not know as an argument, and does not repeat it", async () => {
    const target = "new";
    for (const [name, settings, code] of [
      [target, { channel: "telegram", settings: { chatId: "1", botToken: LEAK } }, "NOTIFY_SECRET_NOT_ACCEPTED"],
      [target, { channel: "telegram", settings: { chatId: "1", webhookUrl: LEAK } }, "NOTIFY_SECRET_NOT_ACCEPTED"],
      [target, { channel: "telegram", settings: { chatId: "1", [LEAK]: "x" } }, "VALIDATION_ERROR"],
      [target, { channel: "telegram", settings: { chatId: "1" }, [LEAK]: "x" }, "VALIDATION_ERROR"],
      [target, { channel: "telegram", settings: { chatId: "1" }, secrets: [LEAK] }, "VALIDATION_ERROR"],
      [target, { channel: LEAK }, "VALIDATION_ERROR"],
      [target, { channel: "constructor" }, "VALIDATION_ERROR"],
      [target, { channel: "telegram" }, "VALIDATION_ERROR"],
      [target, { channel: "pushover", secrets: ["token"] }, "VALIDATION_ERROR"],
      [target, { channel: "email", settings: { recipients: "a@example.com" } }, "VALIDATION_ERROR"],
      [target, { channel: "ntfy", settings: { topic: "ops", server: `https://me:${LEAK}@ntfy.example` } }, "VALIDATION_ERROR"],
      [target, { channel: "ntfy", settings: { topic: "ops", server: `https://ntfy.example/?auth=${LEAK}` } }, "VALIDATION_ERROR"],
      [target, { channel: "ntfy", settings: { topic: "ops", server: "http://169.254.169.254" } }, "VALIDATION_ERROR"],
      [target, { channel: "ntfy", settings: { topic: "o\u0000ps" } }, "TEXT_NOT_STORABLE"],
      [target, { enabled: false }, "VALIDATION_ERROR"],
      [target, {}, "TARGET_NOT_FOUND"],
      ["x".repeat(81), TELEGRAM, "VALIDATION_ERROR"],
      [undefined, TELEGRAM, "VALIDATION_ERROR"],
    ] as const) {
      expect([settings, await refusal(at.ask("notification-target", name, settings))]).toEqual([settings, code]);
    }
    for (const [name, settings, code] of [
      ["lab", { ...PROVIDER, tokenSecret: LEAK }, "VALIDATION_ERROR"],
      ["lab", { ...PROVIDER, [LEAK]: "x" }, "VALIDATION_ERROR"],
      ["lab", { ...PROVIDER, tokenId: `pdmux@pve!vm=${LEAK}` }, "VALIDATION_ERROR"],
      ["lab", { ...PROVIDER, baseUrl: `https://me:${LEAK}@pve.example.test` }, "VALIDATION_ERROR"],
      ["lab", { ...PROVIDER, baseUrl: "http://pve.example.test" }, "VALIDATION_ERROR"],
      ["lab", { ...PROVIDER, caCertificate: `-----BEGIN PRIVATE KEY-----\n${LEAK}\n-----END PRIVATE KEY-----` }, "VALIDATION_ERROR"],
      ["lab", { ...PROVIDER, caCertificate: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----" }, "VM_PROVIDER_CA_INVALID"],
      ["lab", { ...PROVIDER, vmidMin: 600, vmidMax: 599 }, "VM_PROVIDER_VMID_RANGE_INVALID"],
      ["lab", { tokenId: "pdmux@pve!vm" }, "VALIDATION_ERROR"],
      ["two words", PROVIDER, "VALIDATION_ERROR"],
      ["lab", {}, "VM_PROVIDER_NOT_FOUND"],
      [undefined, PROVIDER, "VALIDATION_ERROR"],
    ] as const) {
      expect([settings, await refusal(at.ask("vm-provider", name, settings))]).toEqual([settings, code]);
    }
    await at.notifier.createTarget({ name: target, channel: "ntfy", settings: { topic: "ops" } }, null);
    expect(await refusal(at.ask("notification-target", target, TELEGRAM))).toBe("TARGET_NAME_TAKEN");
    expect([await db.getRepository(SecretRequest).count(), at.tried]).toEqual([0, []]);
  });

  it("[TC-PDMCP-550] what was made is taken back when the request cannot end, and nobody hears of it", async () => {
    const [target, provider] = [await at.ask("notification-target", "bot", TELEGRAM), await at.ask("vm-provider", "lab", PROVIDER)];
    await db.query("CREATE TRIGGER broken BEFORE UPDATE ON secret_requests BEGIN SELECT RAISE(ABORT, 'broken for the test'); END");
    expect([await at.store(target.id, { botToken: "1:x" }), await at.store(provider.id, { tokenSecret: "x" })]).toEqual(["INTERNAL_ERROR", "INTERNAL_ERROR"]);
    expect([await at.target("bot"), await at.provider("lab"), at.notes, at.changed]).toEqual([null, null, [], 0]);
    await db.query("DROP TRIGGER broken");
    expect([await at.store(target.id, { botToken: "1:x" }), await at.store(provider.id, { tokenSecret: "x" })]).toEqual(["ok", "ok"]);
  });

  it("[TC-PDMCP-550] a provider that somebody makes under that name while the platform is asked refuses the value", async () => {
    const { id } = await at.ask("vm-provider", "lab", PROVIDER);
    at.set.whileTrying = async () => { at.set.whileTrying = async () => undefined; await at.providers.create(at.org, providerInput({ tokenSecret: "by-hand" })); };
    expect([await at.store(id, { tokenSecret: "x" }), (await at.provider("lab"))?.secret, await at.state(id)]).toEqual(["VM_PROVIDER_NAME_TAKEN", "by-hand", "waiting"]);
  });

  it("[TC-PDMCP-550] a target is a server administrator's when it is asked for, shown and stored", async () => {
    at.set.serverAdmin = false;
    expect(await refusal(at.ask("notification-target", "bot", TELEGRAM))).toBe("ADMIN_REQUIRED");
    // A VM provider is the fleet's, as in the settings.
    expect(await refusal(at.ask("vm-provider", "lab", PROVIDER))).toBe("ok");
    at.set.serverAdmin = true;
    const { id } = await at.ask("notification-target", "bot", TELEGRAM);
    at.set.serverAdmin = false;
    expect([await refusal(at.requests.view("u-1", id)), await at.store(id, { botToken: "1:x" }), await at.state(id)]).toEqual(["ADMIN_REQUIRED", "ADMIN_REQUIRED", "key-unusable"]);
    // Lost after the value was judged, right before it is written.
    at.set.serverAdmin = true;
    at.set.between = async () => { at.set.serverAdmin = false; };
    expect(await at.store(id, { botToken: "1:x" })).toBe("SECRET_REQUEST_CLOSED key-unusable");
    expect([await at.target("bot"), at.notes, at.changed]).toEqual([null, [], 0]);
  });

  it("[TC-PDMCP-551] says the channel, and why an address that is a secret cannot be shown", async () => {
    for (const [channel, settings, address, check, hidden, fields] of [
      ["telegram", { chatId: "1" }, "https://api.telegram.org", "official", null, ["botToken"]],
      ["pushover", {}, "https://api.pushover.net/1/messages.json", "official", null, ["token", "userKey"]],
      ["ntfy", { topic: "ops" }, "https://ntfy.sh", "official", null, ["token"]],
      ["ntfy", { topic: "ops", server: "https://ntfy.example/" }, "https://ntfy.example/", "unknown", null, ["token"]],
      ["slack", {}, null, "unknown", "entered", ["webhookUrl"]],
      ["discord", {}, null, "unknown", "entered", ["webhookUrl"]],
      ["teams", {}, null, "unknown", "entered", ["webhookUrl"]],
      ["webhook", {}, null, "unknown", "entered", ["url"]],
    ] as const) {
      const { id } = await at.ask("notification-target", "bot", { channel, settings });
      const view = await at.requests.view("u-1", id);
      const { detail } = view;
      expect([view.target.name, detail.kind === "notification-target" && [detail.channel, detail.addressHidden], view.address, view.addressCheck, view.fields.map(({ name }) => name)])
        .toEqual(["bot", [channel, hidden], address, check, [...fields]]);
    }
  });

  it("[TC-PDMCP-551] an address that a person enters is held to the settings page's rules, and may be corrected", async () => {
    const { id } = await at.ask("notification-target", "hook", { channel: "webhook", secrets: ["url", "signingSecret"] });
    const store = (url: string, signingSecret = "s"): Promise<string> => at.store(id, { url, signingSecret });
    for (const [url, problem] of [["", "empty"], ["hooks.example", "not-url"], ["ftp://hooks.example", "not-url"], ["http://127.0.0.1/x", "private-address"], ["http://[::ffff:a9fe:a9fe]", "private-address"], [`https://hooks.example/${"x".repeat(2_048)}`, "too-long"]] as const) {
      expect([url, await store(url)]).toEqual([url, `SECRET_VALUE_INVALID ${problem}`]);
    }
    for (const [secret, problem] of [[" ", "empty"], ["a\nb", "line-break"], ["a\u0000b", "characters"], ["\ud800", "characters"], ["x".repeat(257), "too-long"]] as const) {
      expect([secret, await store("https://hooks.example/x", secret)]).toEqual([secret, `SECRET_VALUE_INVALID ${problem}`]);
    }
    expect([await at.target("hook"), await at.state(id)]).toEqual([null, "waiting"]);
    expect(await store("https://hooks.example/x")).toBe("ok");
  });

  it("[TC-PDMCP-552] settings that nobody confirmed stay unconfirmed", async () => {
    const { id } = await at.providers.create(at.org, providerInput(), true);
    const asked = await at.ask("vm-provider", "lab");
    // A key writes where new machines report to, after the person had confirmed.
    at.set.between = async () => { await at.providers.update(at.org, id, { enrollUrl: "https://elsewhere.example" }); };
    expect(await at.store(asked.id, { tokenSecret: "new" })).toBe("SECRET_REQUEST_CHANGED");
    expect(await at.view(asked.id)).toMatchObject({ state: "waiting", detail: { confirmed: false, provider: { enrollUrl: "https://elsewhere.example" } } });
    expect(await at.store(asked.id, { tokenSecret: "new" })).toBe("ok");
    expect(await at.providers.get(at.org, id)).toMatchObject({ confirmed: false, enrollUrl: "https://elsewhere.example" });
  });

  it("[TC-PDMCP-561] a CA text with two certificates is refused, and with one its fingerprint is what the page shows", async () => {
    const [CA, OTHER_CA] = readFileSync(join(__dirname, "../vm/vm-provider-address.spec.ts"), "utf8").match(/-----BEGIN CERTIFICATE-----[^`]*?-----END CERTIFICATE-----/g)! as [string, string];
    for (const caCertificate of [`${CA}\n${OTHER_CA}`, `${CA}${CA}`, `\n${OTHER_CA}\n\n${CA}\n`]) {
      const refused = await at.ask("vm-provider", "lab", { ...PROVIDER, caCertificate }).then(() => null, (error: unknown) => error) as { code: string; statusCode: number; message: string } | null;
      expect([refused?.code, refused?.statusCode]).toEqual(["VM_PROVIDER_CA_SINGLE", 400]);
      expect(refused?.message).toContain("shown the fingerprint of one");
    }
    expect(await db.getRepository(SecretRequest).count()).toBe(0);
    const { id } = await at.ask("vm-provider", "lab", { ...PROVIDER, caCertificate: `\n${CA}\n` });
    expect((await at.view(id)).detail).toMatchObject({ provider: { caFingerprint: certificateFingerprint(CA) } });
  });

  it("[TC-PDMCP-555] the secrets of sign-in providers and the mail server are no kind, and the refusal says why", async () => {
    for (const kind of ["oauth-provider", "smtp", LEAK]) {
      const error = await at.ask(kind, "google").then(() => null, (caught: unknown) => caught) as { code: string; message: string };
      expect([error.code, error.message.includes("password reset mail"), error.message.includes("admin Settings page"), error.message.includes(LEAK)]).toEqual(["SECRET_KIND_UNKNOWN", true, true, false]);
    }
    expect(await db.getRepository(SecretRequest).count()).toBe(0);
  });
});
