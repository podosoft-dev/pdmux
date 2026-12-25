import { expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { SecretRequestState, SecretRequestView } from "@pdmux/core";
import { decryptSecret } from "@podosoft/podokit-auth";
import type { DataSource } from "typeorm";
import { AppException } from "../common/app-exception";
import { keepSecretsAtTheirAddress } from "../notifications/target-address";
import { NotifyService, type AuditNote } from "../notify/notify-service";
import { HostVm } from "../vm/host-vm.entity";
import { FakeDriver } from "../vm/testing/fake-driver";
import { providerInput } from "../vm/testing/vm-harness";
import { VmProvider } from "../vm/vm-provider.entity";
import { VmProvidersService } from "../vm/vm-providers.service";
import { NotificationTargetPlace, sqlOver } from "./notification-target";
import type { SecretRequestPlace } from "./secret-request-place";
import { SecretRequest } from "./secret-request.entity";
import { codeOf, pageOf } from "./secret-requests.fixture";
import { SecretRequestsService, type AskingKey, type RecordSecretRequest, type SecretRequestMade } from "./secret-requests.service";
import { VmProviderPlace } from "./vm-provider-secret";

/** Notification targets and VM providers over a real database, with a VM platform that is not there. */

export const PVE = "https://pve.example.test:8006";
export const TELEGRAM = { channel: "telegram", settings: { chatId: "-100", topicId: "7" } };
export const PROVIDER = { baseUrl: PVE, tokenId: "pdmux@pve!vm", defaultTemplateNode: "n1", defaultTemplateVmid: 9001, defaultCores: 2, enrollUrl: "http://192.0.2.7:5001" };
type Values = Record<string, string>;

export interface ItemBench {
  db: DataSource;
  org: string;
  requests: SecretRequestsService;
  providers: VmProvidersService;
  notifier: NotifyService;
  driver: FakeDriver;
  /** Every secret the platform was tried with, and where. */
  tried: [address: string, secret: string][];
  /** What the test turns, and what happens once the request was looked at, while the platform is asked and before the writing. */
  set: { now: number; keyWorks: boolean; serverAdmin: boolean; looked: () => Promise<unknown>; between: () => Promise<unknown>; whileTrying: () => Promise<unknown> };
  audited: { action: string; id: string | undefined; metadata: Record<string, unknown> }[];
  notes: AuditNote[];
  changed: number;
  /** A name that no other test has: the targets are the whole server's. */
  name(text: string): string;
  ask(kind: string, target: string | undefined, settings?: Record<string, unknown>): Promise<SecretRequestMade>;
  /** What the page shows, which a value is sent for from then on. */
  view(id: string): Promise<SecretRequestView>;
  store(id: string, values: Values): Promise<string>;
  state(id: string): Promise<SecretRequestState>;
  target(name: string): Promise<{ id: string; channel: string; enabled: boolean; settings: Values; secrets: Values } | null>;
  provider(name: string): Promise<{ row: VmProvider; secret: string } | null>;
}

export function itemBench(db: DataSource): ItemBench {
  process.env.BETTER_AUTH_SECRET ??= "secret-requests-test-secret-of-at-least-32";
  const org = `org-${randomUUID().slice(0, 8)}`;
  const driver = new FakeDriver();
  const tried: ItemBench["tried"] = [];
  const nothing = async (): Promise<undefined> => undefined;
  const set: ItemBench["set"] = { now: Date.now(), keyWorks: true, serverAdmin: true, looked: nothing, between: nothing, whileTrying: nothing };
  const providers = new VmProvidersService(db.getRepository(VmProvider), db.getRepository(HostVm), (_kind, config, secret) => {
    tried.push([config.baseUrl, secret]);
    const own = Object.create(driver) as FakeDriver;
    own.test = async () => { await set.whileTrying(); return driver.test(); };
    return own;
  });
  const notes: AuditNote[] = [];
  const sql = sqlOver(db.manager);
  // Only deleting a target asks for a transaction of its own.
  Object.assign(sql, { begin: (work: (tx: typeof sql) => Promise<unknown>) => work(sql) });
  const notifier = new NotifyService({ sql, audit: (note) => { notes.push(note); } });
  keepSecretsAtTheirAddress(notifier, sql);
  const places: SecretRequestPlace[] = [new NotificationTargetPlace(db, () => notifier, async () => set.serverAdmin), new VmProviderPlace(() => providers)];
  for (const place of places) {
    const take = place.take.bind(place);
    place.take = async (request, values) => { await set.looked(); const write = await take(request, values); await set.between(); return write; };
  }
  const requests = new SecretRequestsService({
    db, places, now: () => set.now, keyWorks: async () => set.keyWorks, assertMayManage: async () => undefined, organizationName: async () => "Acme",
    permissions: { require: async () => { throw new Error("neither kind needs one"); }, holds: async () => false },
  });
  const audited: ItemBench["audited"] = [];
  const record: RecordSecretRequest = async (action, { id, metadata }) => { audited.push({ action, id, metadata }); };
  const key: AskingKey = { credential: "api-key", keyId: `${org}-key`, keyName: "deploy", userId: "u-1", organizationId: org };
  const page = pageOf((id) => requests.view("u-1", id));
  const bench: ItemBench = {
    db, org, requests, providers, notifier, driver, tried, set, audited, notes, changed: 0,
    name: (text) => `${text}-${org}`,
    ask: async (kind, target, settings = {}) => {
      const made = await requests.ask(key, { kind, ...(target === undefined ? {} : { target }), settings });
      await page.opened(made.id);
      return made;
    },
    view: page.view,
    store: async (id, values) => codeOf(requests.store("u-1", id, { values, digest: await page.digest(id) }, record)),
    state: async (id) => (await requests.status(key, id)).state,
    target: async (name) => {
      const [row] = await db.query<{ id: string; channel: string; enabled: unknown; settings: string; secrets: string }[]>('SELECT * FROM "notify_targets" WHERE "name" = $1', [name]);
      if (!row) return null;
      const secrets = Object.fromEntries(Object.entries(JSON.parse(row.secrets) as Values).map(([key, sealed]) => [key, decryptSecret(sealed)]));
      return { id: row.id, channel: row.channel, enabled: Boolean(row.enabled), settings: JSON.parse(row.settings) as Values, secrets };
    },
    provider: async (name) => {
      const row = await providers.named(org, name);
      return row && { row, secret: decryptSecret(row.secret) };
    },
  };
  notifier.onTargetsChanged(() => { bench.changed += 1; });
  return bench;
}

/** What has to hold on SQLite and on PostgreSQL alike. */
export function itemCases(open: () => ItemBench): void {
  it("[TC-PDMCP-550] a target and a provider are nowhere until the person enters the value, and then as they were asked for", async () => {
    const at = open();
    const [bot, lab] = [at.name("bot"), "lab"];
    const target = await at.ask("notification-target", bot, { ...TELEGRAM, enabled: false });
    const provider = await at.ask("vm-provider", lab, PROVIDER);
    expect(target).toMatchObject({ target: { type: "notification-target", id: null, name: bot }, address: "https://api.telegram.org", addressCheck: "official", replaces: false });
    expect(provider).toMatchObject({ target: { type: "vm-provider", id: null, name: lab }, address: PVE, addressCheck: "unknown", replaces: false });
    expect([await at.target(bot), await at.providers.list(at.org), at.tried, at.notes]).toEqual([null, [], [], []]);

    expect(await at.requests.view("u-1", target.id)).toMatchObject({
      state: "waiting", target: { id: null }, replaces: false, fields: [{ name: "botToken", maxLength: 128 }],
      detail: { kind: "notification-target", action: "create", channel: "telegram", addressHidden: null, target: { enabled: false, settings: { chatId: "-100", topicId: "7" } } },
    });
    expect(await at.requests.view("u-1", provider.id)).toMatchObject({
      state: "waiting", target: { id: null }, replaces: false, fields: [{ name: "tokenSecret", maxLength: 512 }],
      detail: {
        kind: "vm-provider", action: "create", confirmed: false,
        provider: { platform: "proxmox", tokenId: "pdmux@pve!vm", caFingerprint: null, enrollUrl: "http://192.0.2.7:5001", defaults: { template: { node: "n1", vmid: 9001 }, cores: 2, memoryMb: 16_384 } },
      },
    });

    expect(await at.store(target.id, { botToken: " 1:one " })).toBe("ok");
    expect(await at.store(provider.id, { tokenSecret: " two\t" })).toBe("ok");
    const made = await at.target(bot);
    expect(made).toEqual({ id: made!.id, channel: "telegram", enabled: false, settings: { chatId: "-100", topicId: "7" }, secrets: { botToken: "1:one" } });
    const { row, secret } = (await at.provider(lab))!;
    expect([secret, row.config.baseUrl, row.config.tokenId, row.config.defaults.cores, row.config.enrollUrl, row.confirmedSettings]).toEqual(["two", PVE, "pdmux@pve!vm", 2, "http://192.0.2.7:5001", null]);
    expect(at.tried).toEqual([[PVE, "two"]]);

    // From now on the request names what it made, and the reader of the bots' updates hears of it.
    for (const [id, item] of [[target.id, made!.id], [provider.id, row.id]] as const) {
      expect(await at.requests.view("u-1", id)).toMatchObject({ state: "stored", target: { id: item } });
      expect(at.audited).toContainEqual({ action: "secret-request.store", id: item, metadata: expect.objectContaining({ requestId: id, replaced: false }) });
      expect(await at.store(id, { [id === target.id ? "botToken" : "tokenSecret"]: "again" })).toBe("SECRET_REQUEST_CLOSED stored");
    }
    expect([at.changed, at.notes.map(({ action, actorId, targetId }) => [action, actorId, targetId])]).toEqual([1, [["notifier.target.create", "u-1", made!.id]]]);
  });

  it("[TC-PDMCP-550] five failures of each leave nothing but the waiting request, and the sixth try stores", async () => {
    const at = open();
    const provider = await at.ask("vm-provider", "lab", PROVIDER);
    at.driver.failTest = new AppException("VM_PROVIDER_AUTH_FAILED", "The provider rejected the credentials", 502);
    for (let nth = 0; nth < 5; nth += 1) expect(await at.store(provider.id, { tokenSecret: `wrong-${nth}` })).toBe("VM_PROVIDER_AUTH_FAILED");
    // Somebody makes one of that name by hand meanwhile.
    const bot = at.name("bot");
    const target = await at.ask("notification-target", bot, TELEGRAM);
    const { id: byHand } = await at.notifier.createTarget({ name: bot, channel: "ntfy", settings: { topic: "ops" } }, null);
    at.notes.length = 0;
    for (let nth = 0; nth < 5; nth += 1) expect(await at.store(target.id, { botToken: "1:x" })).toBe("TARGET_NAME_TAKEN");

    expect([await at.providers.list(at.org), at.notes, (await at.target(bot))?.channel]).toEqual([[], [], "ntfy"]);
    expect(await at.db.getRepository(SecretRequest).countBy({ organizationId: at.org })).toBe(2);
    expect([await at.state(provider.id), await at.state(target.id)]).toEqual(["waiting", "waiting"]);
    at.driver.failTest = null;
    await at.notifier.deleteTarget(byHand, null);
    expect([await at.store(provider.id, { tokenSecret: "right" }), await at.store(target.id, { botToken: "1:x" })]).toEqual(["ok", "ok"]);

    // Asked for five times, one of each waits.
    const again = [];
    for (let nth = 0; nth < 5; nth += 1) again.push((await at.ask("vm-provider", "lab-2", PROVIDER)).id, (await at.ask("notification-target", at.name("bot-2"), TELEGRAM)).id);
    const states = await Promise.all(again.map((id) => at.state(id)));
    expect([states.filter((state) => state === "waiting").length, states.filter((state) => state === "replaced").length]).toEqual([2, 8]);
    expect([await at.target(at.name("bot-2")), await at.provider("lab-2")]).toEqual([null, null]);
  });

  it("[TC-PDMCP-550] a request that cannot end makes nothing, and neither does one whose key stops working while the platform is asked", async () => {
    const at = open();
    const bot = at.name("bot");
    const target = await at.ask("notification-target", bot, TELEGRAM);
    const provider = await at.ask("vm-provider", "lab", PROVIDER);
    const update = at.db.getRepository(SecretRequest);
    // Its row is gone when the value is written.
    at.set.between = async () => { at.set.between = async () => undefined; await update.delete({ id: target.id }); };
    expect(await at.store(target.id, { botToken: "1:x" })).toBe("SECRET_REQUEST_NOT_FOUND");
    expect([await at.target(bot), at.notes, at.changed]).toEqual([null, [], 0]);

    at.set.whileTrying = async () => { at.set.keyWorks = false; };
    expect(await at.store(provider.id, { tokenSecret: "right" })).toBe("SECRET_REQUEST_CLOSED key-unusable");
    expect(await at.provider("lab")).toBeNull();
  });

  it("[TC-PDMCP-552] replaces the secret of either and leaves the address and every other setting as they are", async () => {
    const at = open();
    const bot = at.name("bot");
    const made = await at.notifier.createTarget({ name: bot, channel: "telegram", enabled: false, settings: { botToken: "1:old", chatId: "-100", locale: "ko" } }, null);
    const lab = await at.providers.create(at.org, providerInput({ tokenSecret: "old" }), true);
    const before = { target: await at.target(bot), provider: await at.providers.get(at.org, lab.id) };
    at.tried.length = 0;

    const target = await at.ask("notification-target", bot);
    const provider = await at.ask("vm-provider", "lab");
    expect([target, provider]).toMatchObject([{ replaces: true, target: { id: made.id }, address: "https://api.telegram.org" }, { replaces: true, target: { id: lab.id }, address: PVE }]);
    expect(await at.requests.view("u-1", target.id)).toMatchObject({ replaces: true, detail: { action: "replace", channel: "telegram", target: { enabled: false, settings: { chatId: "-100", locale: "ko" } } } });
    expect(await at.requests.view("u-1", provider.id)).toMatchObject({ replaces: true, detail: { action: "replace", confirmed: true, provider: { tokenId: "pdmux@pve!vm-provider", defaults: { pool: "pdmux" } } } });
    at.driver.failTest = new AppException("VM_PROVIDER_AUTH_FAILED", "The provider rejected the credentials", 502);
    expect(await at.store(provider.id, { tokenSecret: "wrong" })).toBe("VM_PROVIDER_AUTH_FAILED");
    expect((await at.provider("lab"))?.secret).toBe("old");
    at.driver.failTest = null;

    expect([await at.store(target.id, { botToken: "1:new" }), await at.store(provider.id, { tokenSecret: "new" })]).toEqual(["ok", "ok"]);
    expect(await at.target(bot)).toEqual({ ...before.target!, secrets: { botToken: "1:new" } });
    const after = await at.providers.get(at.org, lab.id);
    // Confirmed as before: the settings are the ones a person confirmed, and a person entered the secret.
    expect(after).toEqual({ ...before.provider, settingsKey: after.settingsKey, lastTestedAt: after.lastTestedAt });
    expect([after.confirmed, (await at.provider("lab"))?.secret, at.tried]).toEqual([true, "new", [[PVE, "wrong"], [PVE, "new"]]]);
    expect(at.audited.at(-1)).toMatchObject({ id: lab.id, metadata: { replaced: true } });
  });

  it("[TC-PDMCP-552] goes only to the address, the certificate and the token it was asked for, also when they change while it is stored", async () => {
    const at = open();
    const away = "https://elsewhere.example.test:8006";
    const { id } = await at.providers.create(at.org, providerInput({ tokenSecret: "old" }));
    for (const change of [{ baseUrl: away, tokenSecret: "theirs" }, { tokenId: "other@pve!token" }]) {
      for (const moment of ["before", "looked", "whileTrying", "between"] as const) {
        await at.providers.update(at.org, id, { baseUrl: PVE, tokenId: "pdmux@pve!vm-provider", tokenSecret: "old" });
        const { id: asked } = await at.ask("vm-provider", "lab");
        const move = (): Promise<unknown> => at.providers.update(at.org, id, change);
        if (moment === "before") await move();
        else at.set[moment] = async () => { at.set[moment] = async () => undefined; await move(); };
        at.tried.length = 0;
        expect([change, moment, await at.store(asked, { tokenSecret: "for-home" })]).toEqual([change, moment, "SECRET_REQUEST_CLOSED address-changed"]);
        expect(at.tried.filter(([address, secret]) => secret === "for-home" && address !== PVE)).toEqual([]);
        expect([await at.state(asked), (await at.provider("lab"))?.secret]).toEqual(["address-changed", change.tokenSecret ?? "old"]);
      }
    }
    const gone = await at.ask("vm-provider", "lab");
    await at.providers.remove(at.org, id);
    await at.providers.create(at.org, providerInput({ tokenSecret: "again" }));
    expect([await at.store(gone.id, { tokenSecret: "x" }), (await at.provider("lab"))?.secret]).toEqual(["SECRET_REQUEST_CLOSED target-gone", "again"]);

    const phones = at.name("phones");
    const ntfy = await at.notifier.createTarget({ name: phones, channel: "ntfy", settings: { topic: "ops", server: "https://ntfy.example" } }, null);
    const first = await at.ask("notification-target", phones);
    expect(first).toMatchObject({ address: "https://ntfy.example", addressCheck: "unknown", replaces: false, settings: { secrets: ["token"] } });
    at.set.between = async () => { at.set.between = async () => undefined; await at.notifier.updateTarget(ntfy.id, { settings: { server: "https://elsewhere.example" } }, null); };
    expect(await at.store(first.id, { token: "tk" })).toBe("SECRET_REQUEST_CLOSED address-changed");
    expect((await at.target(phones))?.secrets).toEqual({});
    const second = await at.ask("notification-target", phones);
    await at.notifier.deleteTarget(ntfy.id, null);
    expect([await at.store(second.id, { token: "tk" }), await at.state(second.id)]).toEqual(["SECRET_REQUEST_CLOSED target-gone", "target-gone"]);
  });

  it("[TC-PDMCP-560] settings that changed since the page was read, or while the value is judged, store nothing", async () => {
    const at = open();
    const { id: lab } = await at.providers.create(at.org, providerInput({ tokenSecret: "old" }));
    const bot = at.name("bot");
    const { id: target } = await at.notifier.createTarget({ name: bot, channel: "telegram", enabled: false, settings: { botToken: "1:old", chatId: "-100" } }, null);
    const [provider, message] = [await at.ask("vm-provider", "lab"), await at.ask("notification-target", bot)];
    for (const [nth, moment] of ([null, "whileTrying", "between"] as const).entries()) {
      const change = (): Promise<unknown> => at.providers.update(at.org, lab, { enrollUrl: `https://elsewhere-${nth}.example` });
      if (moment) at.set[moment] = async () => { at.set[moment] = async () => undefined; await change(); };
      else await change();
      expect([moment, await at.store(provider.id, { tokenSecret: "new" })]).toEqual([moment, "SECRET_REQUEST_CHANGED"]);
      expect(await at.view(provider.id)).toMatchObject({ state: "waiting", detail: { provider: { enrollUrl: `https://elsewhere-${nth}.example` } } });
    }
    // Changed before the press, nothing was sent to the platform.
    expect(at.tried.filter(([, secret]) => secret === "new")).toHaveLength(2);
    // Who receives, and whether it is on.
    for (const change of [{ settings: { chatId: "-200" } }, { enabled: true }]) {
      at.set.between = async () => { at.set.between = async () => undefined; await at.notifier.updateTarget(target, change, null); };
      expect([change, await at.store(message.id, { botToken: "1:new" })]).toEqual([change, "SECRET_REQUEST_CHANGED"]);
      await at.view(message.id);
    }
    expect([(await at.provider("lab"))?.secret, (await at.target(bot))?.secrets]).toEqual(["old", { botToken: "1:old" }]);
    expect([await at.store(provider.id, { tokenSecret: "new" }), await at.store(message.id, { botToken: "1:new" })]).toEqual(["ok", "ok"]);
  });

  it("[TC-PDMCP-552] a webhook's signing secret stays with the URL it was asked for, and another URL asks for it again", async () => {
    const at = open();
    const hook = at.name("hook");
    const { id } = await at.notifier.createTarget({ name: hook, channel: "webhook", settings: { url: "https://hooks.example/one", signingSecret: "s-1" } }, null);
    const signing = await at.ask("notification-target", hook, { secrets: ["signingSecret"] });
    expect(signing).toMatchObject({ address: null, replaces: true });
    expect((await at.requests.view("u-1", signing.id)).detail).toMatchObject({ channel: "webhook", addressHidden: "stored" });
    expect(await at.store(signing.id, { signingSecret: "κλειδί-2" })).toBe("ok");
    expect((await at.target(hook))?.secrets).toEqual({ url: "https://hooks.example/one", signingSecret: "κλειδί-2" });

    const late = await at.ask("notification-target", hook, { secrets: ["signingSecret"] });
    await at.notifier.updateTarget(id, { settings: { url: "https://elsewhere.example", signingSecret: "s-3" } }, null);
    expect(await at.store(late.id, { signingSecret: "for-one" })).toBe("SECRET_REQUEST_CLOSED address-changed");
    expect((await at.target(hook))?.secrets.signingSecret).toBe("s-3");

    expect(await codeOf(at.ask("notification-target", hook, { secrets: ["url"] }))).toBe("VALIDATION_ERROR");
    const both = await at.ask("notification-target", hook);
    expect(both.settings.secrets).toEqual(["url", "signingSecret"]);
    expect(await at.store(both.id, { url: "https://hooks.example/two", signingSecret: "s-4" })).toBe("ok");
    expect((await at.target(hook))?.secrets).toEqual({ url: "https://hooks.example/two", signingSecret: "s-4" });
  });
}
