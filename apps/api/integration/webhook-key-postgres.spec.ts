/**
 * A webhook's address and the key it is written down for, on a real PostgreSQL: the column over a database an older server still
 * uses, and two callers who ask for a new address at once while deliveries come in.
 *
 * ⚠ SQLITE CANNOT SHOW THE SECOND. It has one connection, so two requests never overlap there.
 *
 * Run it against any PostgreSQL server whose user may create a database, from `apps/api`:
 *
 *   DATABASE_URL=postgres://user:password@127.0.0.1:5432/postgres bun test integration/webhook-key-postgres.spec.ts
 *
 * It makes a database of its own from the product's migrations, uses only that one and drops it. Without
 * `DATABASE_URL` it is skipped; the migration gate (`bun run test:migrations`) runs it on its own server.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource } from "typeorm";

import { validateEnv } from "../src/config/env.validation";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { databaseUrl } from "../src/database/database";
import { AddWebhookKey1797401700000 } from "../src/migrations/1797401700000-AddWebhookKey";
import { flow, HOST, type Json } from "../src/workflows/engine-run.fixture";
import { engineFixture, ORG } from "../src/workflows/run-places.fixture";
import { Workflow, WorkflowRun } from "../src/workflows/workflow.entity";
import { WorkflowsService, type WorkflowActor } from "../src/workflows/workflows.service";

setDefaultTimeout(120_000);

const server = process.env.DATABASE_URL?.startsWith("postgres") ? process.env.DATABASE_URL
  : process.env.PDMUX_MIGRATION_TEST_ISOLATED === "1" ? databaseUrl(validateEnv(process.env), "postgres") : null;
if (server === null) console.warn("Skipped: set DATABASE_URL to a PostgreSQL server to ask for webhook addresses against it");

const ROUNDS = 25;
const name = `pdmux_hook_key_${randomUUID().replaceAll("-", "")}`;
const sources: DataSource[] = [];

async function admin(statement: string): Promise<void> {
  const source = new DataSource({ type: "postgres", url: server! });
  await source.initialize();
  try {
    await source.query(statement);
  } finally {
    await source.destroy();
  }
}

const owner: WorkflowActor = { id: "owner", name: "Owner", canManage: true, person: true };
const byKey: WorkflowActor = { id: "owner", name: "Owner", canManage: true, viaKey: { id: "key-1", name: "laptop" } };
const hook = (): Json => flow([{ id: "build", type: "host.exec", config: { hostId: HOST, command: "build" } }], [["start", "build"]], { trigger: { type: "trigger.webhook" } });

describe.skipIf(server === null)("[TC-PDAUTO-641] the key of a webhook's address on PostgreSQL", () => {
  /** Two server processes over the one database, with a connection pool each. */
  let a: WorkflowsService;
  let b: WorkflowsService;

  beforeAll(async () => {
    await admin(`CREATE DATABASE "${name}"`);
    const url = new URL(server!);
    url.pathname = `/${name}`;
    const env = { ...process.env, DATABASE_URL: url.toString() };
    const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, ".."), env, stdout: "pipe", stderr: "pipe" });
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
    for (let index = 0; index < 2; index++) {
      const source = createAppDataSource(createDataSourceOptions(env));
      await source.initialize();
      sources.push(source);
    }
    a = (await engineFixture(sources[0]!)).service;
    b = (await engineFixture(sources[1]!)).service;
  });

  afterAll(async () => {
    for (const source of sources) await source.destroy();
    await admin(`DROP DATABASE IF EXISTS "${name}"`);
  });

  it("takes the column away and gives it back with the rows there are, as an older server leaves them", async () => {
    const runner = sources[0]!.createQueryRunner();
    try {
      const { id } = await a.create(ORG, owner, hook());
      await new AddWebhookKey1797401700000().down(runner);
      // What an older server writes: it names no such column.
      await runner.query(`UPDATE "workflows" SET "webhookTokenHash" = $1 WHERE "id" = $2`, [randomUUID(), id]);
      await new AddWebhookKey1797401700000().up(runner);
      await runner.query(`UPDATE "workflows" SET "webhookTokenHash" = $1 WHERE "id" = $2`, [randomUUID(), id]);
      expect(await runner.query(`SELECT "webhookKeyId" FROM "workflows" WHERE "id" = $1`, [id])).toEqual([{ webhookKeyId: null }]);
    } finally {
      await runner.release();
    }
  });

  it("belongs to the address that works, when a person and a key ask for one at once, and so does every run it starts", async () => {
    const workflows = sources[0]!.getRepository(Workflow);
    const runs = sources[0]!.getRepository(WorkflowRun);
    const { id } = await a.create(ORG, owner, hook());
    await workflows.update({ id }, { enabled: true });
    const start = async (service: WorkflowsService, token: string): Promise<string | null | undefined> =>
      service.receiveWebhook(token, new Headers(), "{}", async () => true).then(({ run }) => run.startedViaKeyId, () => undefined);
    const won = { person: 0, key: 0 };
    let token = (await a.rotateWebhook(ORG, id, owner)).token;
    let held: string | null = null;
    for (let round = 0; round < ROUNDS; round += 1) {
      // A delivery to the old address meanwhile is a run of whoever made that one, or none.
      const [mine, theirs, during] = await Promise.all([a.rotateWebhook(ORG, id, owner), b.rotateWebhook(ORG, id, byKey), start(b, token)]);
      expect([held, undefined]).toContain(during);
      const [person, key] = [await start(a, mine.token), await start(b, theirs.token)];
      // One address works, and it is its maker's.
      expect([person, key].filter((one) => one !== undefined)).toHaveLength(1);
      if (person === undefined) expect(key).toBe("key-1");
      else expect(person).toBeNull();
      held = person === undefined ? "key-1" : null;
      token = person === undefined ? theirs.token : mine.token;
      won[person === undefined ? "key" : "person"] += 1;
      expect((await workflows.findOneByOrFail({ id })).webhookKeyId).toBe(held);
    }
    expect(await runs.countBy({ workflowId: id })).toBeGreaterThanOrEqual(ROUNDS);
    console.log(`the last to ask: ${JSON.stringify(won)}`);
  });
});
