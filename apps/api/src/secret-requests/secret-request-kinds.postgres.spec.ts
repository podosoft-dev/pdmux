import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";

import { APP_ENTITIES } from "../database/entities";
import { credentialsHarness, ORG } from "../host-credentials/host-credentials.fixture";
import { CLOUDFLARE_CHOICE } from "../integrations/cloudflare-answers.fixture";
import { IntegrationConnection } from "../integrations/integration-connection.entity";
import { Workflow } from "../workflows/workflow.entity";
import { HostCredentialPlace } from "./host-credential";
import { CF_TOKEN, cloudflareBench, kindCases, webhookBench } from "./secret-request-kinds.cases.fixture";
import { kindBench, OWNER } from "./secret-request-kinds.fixture";

/** Runs when `PDMUX_TEST_POSTGRES_URL` names a server, as `bun run test:migrations` does in CI; it makes databases of its own and drops them after. */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED && !SERVER) throw new Error("bun run test:migrations has to name its server: these cases would be skipped");
setDefaultTimeout(60_000);

describe.skipIf(!SERVER)("further kinds of secret requests on PostgreSQL", () => {
  const name = `pdmux_secret_kinds_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let admin: DataSource;
  let db: DataSource;
  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET ??= "secret-requests-test-secret-of-at-least-32";
    admin = await new DataSource({ type: "postgres", url: SERVER }).initialize();
    await admin.query(`CREATE DATABASE "${name}"`);
    db = await new DataSource({ type: "postgres", url: Object.assign(new URL(SERVER), { pathname: `/${name}` }).href, entities: APP_ENTITIES, synchronize: true, extra: { max: 24 } }).initialize();
  });
  afterAll(async () => {
    await db?.destroy();
    await admin?.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin?.destroy();
  });

  kindCases(() => db);

  it("[TC-PDMCP-556] a press waits for an address that is being replaced, and then makes none", async () => {
    const at = webhookBench(db);
    const workflow = await at.workflow();
    await at.service.rotateWebhook(at.org, workflow, OWNER);
    const id = await at.ask(workflow);
    let pressed: Promise<string> | undefined;
    let done = false;
    await db.transaction(async (manager) => {
      await manager.getRepository(Workflow).update({ id: workflow }, { webhookTokenHash: "0".repeat(64) });
      pressed = at.tried(id).finally(() => { done = true; });
      await Bun.sleep(300);
      expect(done).toBe(false);
    });
    expect(await pressed).toBe("SECRET_REQUEST_CLOSED address-changed");
    expect((await db.getRepository(Workflow).findOneByOrFail({ id: workflow })).webhookTokenHash).toBe("0".repeat(64));
  });

  it("[TC-PDMCP-553] a token that waits for another first connection finds that one there, and stores nothing", async () => {
    const at = cloudflareBench(db);
    const id = await at.ask();
    let stored: Promise<string> | undefined;
    let done = false;
    await db.transaction(async (manager) => {
      await manager.getRepository(IntegrationConnection).save({ organizationId: at.org, provider: "cloudflare", config: { baseDomain: "theirs.example.com" }, secret: "sealed", enabled: true });
      stored = at.tried(id, { apiToken: CF_TOKEN, ...CLOUDFLARE_CHOICE }).finally(() => { done = true; });
      await Bun.sleep(300);
      expect(done).toBe(false);
    });
    expect(await stored).toBe("SECRET_REQUEST_CLOSED target-gone");
    expect((await at.connections()).map(({ config }) => config.baseDomain)).toEqual(["theirs.example.com"]);
  });

  it("[TC-PDMCP-554] of ten values at once for a new credential one makes it, and the next change finds the turn free", async () => {
    const h = await credentialsHarness(SERVER);
    try {
      const at = kindBench(h.db, new HostCredentialPlace(h.service), ORG);
      const host = await h.host(["build"]);
      const id = await at.ask("deploy", { credential: { kind: "env", target: "DEPLOY_TOKEN", targets: [{ tag: "build" }] } });
      // One process: the scope's turn is kept in it (`HostCredentialsService`).
      const said = await Promise.all(Array.from({ length: 10 }, (_, nth) => at.tried(id, { value: `made-up-value-${nth}` })));
      expect(said.filter((code) => code === "ok")).toHaveLength(1);
      expect(new Set(said)).toEqual(new Set(["ok", "SECRET_REQUEST_CLOSED stored"]));
      expect((await h.service.itemsFor(ORG, host)).items.map(({ value }) => value)).toEqual([`made-up-value-${said.indexOf("ok")}`]);
      expect((await h.service.list(ORG)).credentials).toHaveLength(1);
      await h.service.remove(ORG, (await h.service.list(ORG)).credentials[0]!.id);
    } finally { await h.close(); }
  });
});
