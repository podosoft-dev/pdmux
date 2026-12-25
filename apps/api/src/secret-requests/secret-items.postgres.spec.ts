import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { InitNotifyTargets1792200000000 } from "../migrations/1792200000000-InitNotifyTargets";
import { AddSecretRequests1797403000000 } from "../migrations/1797403000000-AddSecretRequests";
import { HostVm } from "../vm/host-vm.entity";
import { providerInput } from "../vm/testing/vm-harness";
import { VmProvider } from "../vm/vm-provider.entity";
import { itemBench, itemCases, TELEGRAM } from "./secret-items.fixture";
import { SecretRequest } from "./secret-request.entity";

/** Runs when `PDMUX_TEST_POSTGRES_URL` names a server, as `bun run test:migrations` does in CI; it makes a database of its own and drops it after. */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED && !SERVER) throw new Error("bun run test:migrations has to name its server: these cases would be skipped");
setDefaultTimeout(60_000);

describe.skipIf(!SERVER)("secrets of notification targets and VM providers on PostgreSQL", () => {
  const name = `pdmux_secret_items_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: DataSource;
  let db: DataSource;
  beforeAll(async () => {
    admin = await new DataSource({ type: "postgres", url: SERVER }).initialize();
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = Object.assign(new URL(SERVER), { pathname: `/${name}` }).href;
    const first = await new DataSource({ type: "postgres", url, entities: [HostVm, VmProvider], synchronize: true }).initialize();
    const runner = first.createQueryRunner();
    await new InitNotifyTargets1792200000000().up(runner);
    await new AddSecretRequests1797403000000().up(runner);
    await runner.release();
    await first.destroy();
    db = await new DataSource({ type: "postgres", url, entities: [HostVm, SecretRequest, VmProvider], extra: { max: 24 } }).initialize();
  });
  afterAll(async () => {
    await db?.destroy();
    await admin?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.destroy();
  });

  itemCases(() => itemBench(db));

  it("[TC-PDMCP-550] a target of the same name that is being made at the same time is waited for, and refuses the value", async () => {
    const at = itemBench(db);
    const bot = at.name("bot");
    const { id } = await at.ask("notification-target", bot, TELEGRAM);
    let stored: Promise<string> | undefined;
    let done = false;
    await db.transaction(async (manager) => {
      await manager.query(`INSERT INTO "notify_targets" ("id", "name", "channel", "settings", "secrets") VALUES ($1, $2, 'ntfy', '{"topic":"ops"}', '{}')`, [randomUUID(), bot]);
      stored = at.store(id, { botToken: "1:x" }).finally(() => { done = true; });
      await Bun.sleep(300);
      expect(done).toBe(false);
    });
    expect([await stored, await at.state(id), (await at.target(bot))?.channel]).toEqual(["TARGET_NAME_TAKEN", "waiting", "ntfy"]);
  });

  it("[TC-PDMCP-552] a secret waits for an address that is being written, and is refused by it", async () => {
    const at = itemBench(db);
    const phones = at.name("phones");
    const { id } = await at.notifier.createTarget({ name: phones, channel: "ntfy", settings: { topic: "ops" } }, null);
    const asked = await at.ask("notification-target", phones);
    let stored: Promise<string> | undefined;
    let done = false;
    await db.transaction(async (manager) => {
      await manager.query(`UPDATE "notify_targets" SET "settings" = '{"topic":"ops","server":"https://elsewhere.example"}' WHERE "id" = $1`, [id]);
      stored = at.store(asked.id, { token: "tk" }).finally(() => { done = true; });
      await Bun.sleep(300);
      expect(done).toBe(false);
    });
    expect([await stored, (await at.target(phones))?.secrets]).toEqual(["SECRET_REQUEST_CLOSED address-changed", {}]);

    const { id: lab } = await at.providers.create(at.org, providerInput({ tokenSecret: "old" }));
    const { id: secret } = await at.ask("vm-provider", "lab");
    done = false;
    await db.transaction(async (manager) => {
      const { config } = await manager.getRepository(VmProvider).findOneByOrFail({ id: lab });
      await manager.getRepository(VmProvider).update({ id: lab }, { config: { ...config, baseUrl: "https://elsewhere.example" } });
      stored = at.store(secret, { tokenSecret: "for-home" }).finally(() => { done = true; });
      await Bun.sleep(300);
      expect(done).toBe(false);
    });
    expect([await stored, (await at.provider("lab"))?.secret]).toEqual(["SECRET_REQUEST_CLOSED address-changed", "old"]);
  });
});
