import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";

import { APP_ENTITIES } from "../database/entities";
import { definition, issueHarness, ORG, OWNER, queueFlow, type Json } from "./issue-flow.fixture";
import { Repositories } from "./issue-projects.fixture";

/**
 * The round of `issue.find`'s repositories on a real PostgreSQL, whose types, null order and locks SQLite does not have. Runs when
 * `PDMUX_TEST_POSTGRES_URL` names a server; it makes a database of its own and drops it after.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const NAME = `pdmux_projects_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const A = "acme/a", B = "acme/b", C = "acme/c";
let admin: DataSource | null = null;
let db: DataSource | null = null;

beforeAll(async () => {
  if (!SERVER) return;
  admin = new DataSource({ type: "postgres", url: SERVER });
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${NAME}"`);
  const url = new URL(SERVER);
  url.pathname = `/${NAME}`;
  db = new DataSource({ type: "postgres", url: url.toString(), entities: [...APP_ENTITIES], synchronize: true });
  await db.initialize();
}, 60_000);

afterAll(async () => {
  await db?.destroy();
  await admin?.query(`DROP DATABASE IF EXISTS "${NAME}"`);
  await admin?.destroy();
});

const config = (...names: string[]): Json => ({ connection: "github", projects: names.map((project) => ({ project, base: "main" })), skip: { held: "any", maxAttempts: 9 } });

describe.skipIf(!SERVER)("[TC-PDAUTO-743] the round on PostgreSQL", () => {
  it("[TC-PDAUTO-743] goes on after the last real run, and a dry run moves nothing on", async () => {
    const h = await issueHarness({ db: db! });
    const repos = new Repositories(h);
    for (const name of [A, B, C]) repos.add(name, 1);
    const { id } = await h.service.create(ORG, OWNER, definition([{ id: "find", type: "issue.find", config: config(A, B, C) }], [["start", "find"]]));
    const keys: unknown[] = [];
    for (const dryRun of [false, true, false, false, true, false]) {
      h.clock.now += 1_000;
      keys.push((await h.output(await h.start(id, { dryRun }))).key);
    }
    expect(keys).toEqual([`${A}#1`, `${B}#1`, `${B}#1`, `${C}#1`, `${A}#1`, `${A}#1`]);
  }, 30_000);

  it("[TC-PDAUTO-776] runs that look at the same moment take different issues", async () => {
    const h = await issueHarness({ db: db! });
    const repos = new Repositories(h);
    const names = ["acme/x", "acme/y"];
    for (const name of names) repos.add(name, 1);
    const { id } = await h.service.create(ORG, OWNER, queueFlow({ ...config(...names), project: undefined }));
    let asking = 0;
    let all = (): void => undefined;
    const together = new Promise<void>((resolve) => (all = resolve));
    h.github.onItsWay = async () => {
      if (++asking === 3) all();
      await together;
    };
    const runs = await Promise.all([1, 2, 3].map(async () => (await h.service.runManual(ORG, id, OWNER, {}, { allowDisabled: true })).id));
    await h.settle();
    const subjects = await Promise.all(runs.map(async (run) => (await h.run(run)).subjectKey));
    expect([...subjects].map(String).sort()).toEqual(["acme/x#1", "acme/y#1", "null"]);
  }, 30_000);
});
