import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { AddResourceShares1797400300000 } from "../migrations/1797400300000-AddResourceShares";

/**
 * The share table as the migration makes it, on a real PostgreSQL: its foreign keys remove a share with
 * what it names. Runs when `PDMUX_TEST_POSTGRES_URL` names a server (the verify Postgres, for example
 * `postgres://podokit:podokit@127.0.0.1:55432/podokit`); it makes a database of its own and drops it after.
 * The tables the shares point at are only their keys here: the cascade is the share table's.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const NAME = `pdmux_shares_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
let admin: DataSource | null = null;
let db: DataSource | null = null;

function database(): DataSource {
  if (!db) throw new Error("no database");
  return db;
}

beforeAll(async () => {
  if (!SERVER) return;
  admin = new DataSource({ type: "postgres", url: SERVER });
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${NAME}"`);
  const url = new URL(SERVER);
  url.pathname = `/${NAME}`;
  db = new DataSource({ type: "postgres", url: url.toString() });
  await db.initialize();
  for (const sql of [
    `CREATE TABLE "user" ("id" text PRIMARY KEY)`,
    `CREATE TABLE "team" ("id" text PRIMARY KEY)`,
    `CREATE TABLE "teamMember" ("id" text PRIMARY KEY)`,
    `CREATE TABLE "hosts" ("id" uuid PRIMARY KEY)`,
    `CREATE TABLE "workflows" ("id" uuid PRIMARY KEY)`,
  ]) await db.query(sql);
  const runner = db.createQueryRunner();
  try {
    await new AddResourceShares1797400300000().up(runner);
  } finally {
    await runner.release();
  }
}, 30_000);

afterAll(async () => {
  await db?.destroy();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}"`);
    await admin.destroy();
  }
});

type Row = { resourceType: string; hostId: string | null; workflowId: string | null; teamId: string };

/** A host, a workflow and teams t1 and t2, shared every way: the host and one of its sessions, and the workflow, to both teams. */
async function shared(): Promise<{ host: string; otherHost: string; workflow: string; otherWorkflow: string; t1: string; t2: string }> {
  const [host, otherHost, workflow, otherWorkflow] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [t1, t2, owner] = [`t1-${randomUUID()}`, `t2-${randomUUID()}`, `owner-${randomUUID()}`];
  await database().query(`INSERT INTO "user" ("id") VALUES ($1)`, [owner]);
  await database().query(`INSERT INTO "team" ("id") VALUES ($1), ($2)`, [t1, t2]);
  await database().query(`INSERT INTO "hosts" ("id") VALUES ($1), ($2)`, [host, otherHost]);
  await database().query(`INSERT INTO "workflows" ("id") VALUES ($1), ($2)`, [workflow, otherWorkflow]);
  const insert = (type: string, hostId: string | null, sessionKey: string | null, workflowId: string | null, teamId: string, level: string): Promise<unknown> =>
    database().query(
      `INSERT INTO "resource_shares" ("id", "resourceType", "hostId", "sessionKey", "workflowId", "homeScope", "teamId", "level", "grantedBy") VALUES ($1, $2, $3, $4, $5, 'personal:owner', $6, $7, $8)`,
      [randomUUID(), type, hostId, sessionKey, workflowId, teamId, level, owner],
    );
  for (const team of [t1, t2]) {
    await insert("host", host, null, null, team, "view");
    await insert("session", host, randomUUID(), null, team, "operate");
    await insert("host", otherHost, null, null, team, "view");
    await insert("workflow", null, null, workflow, team, "run");
    await insert("workflow", null, null, otherWorkflow, team, "view");
  }
  return { host, otherHost, workflow, otherWorkflow, t1, t2 };
}

async function rowsOf(ids: string[]): Promise<Row[]> {
  return database().query(
    `SELECT "resourceType", "hostId", "workflowId", "teamId" FROM "resource_shares" WHERE "hostId" = ANY($1::uuid[]) OR "workflowId" = ANY($1::uuid[]) ORDER BY "resourceType", "teamId"`,
    [ids],
  ) as Promise<Row[]>;
}

describe("the share table's foreign keys on PostgreSQL", () => {
  it.skipIf(!SERVER)("[TC-PDTEAM-035] deleting a host removes its host and session shares, deleting a workflow its shares, and nothing else", async () => {
    const at = await shared();
    const all = [at.host, at.otherHost, at.workflow, at.otherWorkflow];
    expect(await rowsOf(all)).toHaveLength(10);
    await database().query(`DELETE FROM "hosts" WHERE "id" = $1`, [at.host]);
    expect((await rowsOf(all)).filter((row) => row.hostId === at.host)).toEqual([]);
    expect(await rowsOf(all)).toHaveLength(6);
    await database().query(`DELETE FROM "workflows" WHERE "id" = $1`, [at.workflow]);
    expect((await rowsOf(all)).map((row) => [row.resourceType, row.hostId ?? row.workflowId])).toEqual([
      ["host", at.otherHost], ["host", at.otherHost], ["workflow", at.otherWorkflow], ["workflow", at.otherWorkflow],
    ]);
  });

  it.skipIf(!SERVER)("[TC-PDTEAM-036] deleting a team removes every share to it, and none to another team", async () => {
    const at = await shared();
    await database().query(`DELETE FROM "team" WHERE "id" = $1`, [at.t1]);
    const left = await rowsOf([at.host, at.otherHost, at.workflow, at.otherWorkflow]);
    expect(left).toHaveLength(5);
    expect(new Set(left.map((row) => row.teamId))).toEqual(new Set([at.t2]));
  });
});
