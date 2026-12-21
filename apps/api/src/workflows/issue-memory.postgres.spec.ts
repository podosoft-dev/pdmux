import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ISSUE_STATE_LIMITS } from "@pdmux/core";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";

import { APP_ENTITIES } from "../database/entities";
import type { IssueTrackerClient } from "../issue-trackers";
import { IssueMoves } from "./issue-moves";
import { WorkflowIssueMove } from "./issue-move.entity";
import { AddWorkflowIssues1797401400000 } from "../migrations/1797401400000-AddWorkflowIssues";
import { expireRuns } from "./issue-retention";
import { AddWorkflowIssueMoves1797402000000 } from "../migrations/1797402000000-AddWorkflowIssueMoves";
import { WorkflowIssueMemory } from "./workflow-issues";
import { WorkflowIssueRecord, WorkflowRun } from "./workflow.entity";

/**
 * What is remembered of an issue, on a real PostgreSQL as the migration makes the table, written from two connection pools as two
 * servers of one database would. Runs when `PDMUX_TEST_POSTGRES_URL` names a server; it makes a database of its own and drops it after.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const NAME = `pdmux_issues_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const ORG = "org-1";
let admin: DataSource | null = null;
const servers: DataSource[] = [];

const memory = (server: number): WorkflowIssueMemory => {
  const db = servers[server];
  if (!db) throw new Error("no database");
  return new WorkflowIssueMemory(db.getRepository(WorkflowIssueRecord), () => Date.now());
};
const query = async <T>(sql: string, values: unknown[] = []): Promise<T[]> => (await servers[0]?.query(sql, values)) as T[];
const workflow = async (): Promise<string> => {
  const id = randomUUID();
  await query(`INSERT INTO "workflows" ("id") VALUES ($1)`, [id]);
  return id;
};
const to = (workflowId: string, key: string) => ({ workflowId, organizationId: ORG, subject: { key, url: null } });

beforeAll(async () => {
  if (!SERVER) return;
  admin = new DataSource({ type: "postgres", url: SERVER });
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${NAME}"`);
  const url = new URL(SERVER);
  url.pathname = `/${NAME}`;
  for (let each = 0; each < 2; each += 1) {
    const db = new DataSource({ type: "postgres", url: url.toString(), entities: [...APP_ENTITIES], synchronize: false });
    await db.initialize();
    servers.push(db);
  }
  await query(`CREATE TABLE "workflows" ("id" uuid PRIMARY KEY, "currentVersion" integer NOT NULL DEFAULT 1)`);
  await query(`CREATE TABLE "workflow_versions" ("id" uuid PRIMARY KEY, "workflowId" uuid, "version" integer, "definition" text)`);
  await query(`CREATE TABLE "workflow_runs" ("id" uuid PRIMARY KEY, "workflowId" uuid, "organizationId" text, "subjectKey" text,
    "subjectUrl" text, "subjectReset" boolean DEFAULT false, "status" text, "dryRun" boolean DEFAULT false, "cleanupStatus" text DEFAULT 'none',
    "createdAt" timestamptz DEFAULT now(), "finishedAt" timestamptz DEFAULT now(), "updatedAt" timestamptz DEFAULT now())`);
  const runner = servers[0]?.createQueryRunner();
  if (!runner) return;
  try {
    const migration = new AddWorkflowIssues1797401400000();
    await migration.up(runner);
    await migration.down(runner);
    await migration.up(runner);
    const moves = new AddWorkflowIssueMoves1797402000000();
    await moves.up(runner);
    await moves.down(runner);
    await moves.up(runner);
  } finally {
    await runner.release();
  }
}, 30_000);

afterAll(async () => {
  for (const db of servers) await db.destroy();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${NAME}"`);
    await admin.destroy();
  }
});

describe.skipIf(!SERVER)("[TC-PDAUTO-657] two servers writing what is remembered of one issue", () => {
  it("[TC-PDAUTO-665] two workflows compete for one issue across pools and send one change", async () => {
    const key = "OPS-819";
    const ids = await Promise.all([workflow(), workflow()]);
    let sends = 0;
    let readers = 0;
    let both!: () => void;
    const ready = new Promise<void>((resolve) => { both = resolve; });
    const attempts = servers.map(async (db, index) => {
      const run = { id: randomUUID(), organizationId: ORG, workflowId: ids[index]!, dryRun: false };
      let stage = "next";
      const client = {
        async stageOf() {
          if (++readers === 2) both();
          await ready;
          return { stage, updatedAt: null, url: null, assigneeId: null };
        },
        async moveStage() {
          const other = servers[(index + 1) % 2]!;
          expect(await other.manager.existsBy(WorkflowIssueMove, { runId: run.id, status: "sending", subjectKey: key })).toBe(true);
          sends++;
          stage = "work";
          return { comment: null };
        },
      } as unknown as IssueTrackerClient;
      const moves = new IssueMoves(db.manager, Date.now, run, [{ id: "next" }, { id: "work" }], client);
      return moves.move({ key, nodeId: "take", stepId: randomUUID(), connection: "jira", from: ["next"], to: "work", assignee: null, comment: null, giveBack: true });
    });
    const results = await Promise.all(attempts);
    expect(sends).toBe(1);
    expect(results.filter((result) => result.reason === "claimed")).toHaveLength(1);
    expect(results.filter((result) => result.moved === true)).toHaveLength(1);
    for (const id of ids) await query('DELETE FROM "workflows" WHERE "id" = $1', [id]);
  });

  it("[TC-PDAUTO-657] lose none of the names written at the same moment, on a new row and on one that is there", async () => {
    const id = await workflow();
    const names = Array.from({ length: 16 }, (_, index) => `n${index}`);
    for (let issue = 0; issue < 10; issue += 1) {
      const key = `OPS-${issue}`;
      for (const round of ["first", "second 🗂"]) {
        await Promise.all(names.map((name, index) => memory(index % 2).write(to(id, key), { values: { [name]: `${round} ${name}` }, cleared: [] })));
        expect(await memory(0).read(id, key)).toEqual(Object.fromEntries(names.map((name) => [name, `${round} ${name}`])));
      }
      // One clears while another writes.
      await Promise.all([memory(0).write(to(id, key), { values: {}, cleared: ["n0", "n1"] }), memory(1).write(to(id, key), { values: { n2: "later" }, cleared: [] })]);
      const state = await memory(1).read(id, key);
      expect([Object.hasOwn(state, "n0"), Object.hasOwn(state, "n1"), state.n2, Object.keys(state).length]).toEqual([false, false, "later", 14]);
    }
  }, 30_000);

  it("[TC-PDAUTO-657] of one name the later value stays, and it is one of the two whole", async () => {
    const id = await workflow();
    await Promise.all([memory(0).write(to(id, "OPS-1"), { values: { judged: "a" }, cleared: [] }), memory(1).write(to(id, "OPS-1"), { values: { judged: "b" }, cleared: [] })]);
    expect(["a", "b"]).toContain((await memory(0).read(id, "OPS-1")).judged ?? "");
    expect(await query(`SELECT "revision" FROM "workflow_issues" WHERE "workflowId" = $1`, [id])).toEqual([{ revision: 2 }]);
  });
});

describe.skipIf(!SERVER)("[TC-PDAUTO-656] the table on PostgreSQL", () => {
  it("[TC-PDAUTO-660] a run expires once across two sweepers and a concurrent value survives", async () => {
    const id = await workflow();
    const definition = { nodes: [{ type: "issue.find", config: { skip: { remember: "always" } } }] };
    await query(`INSERT INTO "workflow_versions" VALUES ($1, $2, 1, $3)`, [randomUUID(), id, JSON.stringify(definition)]);
    await query(`INSERT INTO "workflow_runs" ("id","workflowId","organizationId","subjectKey","status") VALUES ($1,$2,$3,'OPS-9','failed')`, [randomUUID(), id, ORG]);
    await Promise.all([
      ...servers.map((db) => expireRuns(db.getRepository(WorkflowRun), { workflowId: id }, Date.now())),
      memory(0).write(to(id, "OPS-9"), { values: { seen: "yes" }, cleared: [] }),
    ]);
    expect(await query(`SELECT "state","tries" FROM "workflow_issues" WHERE "workflowId" = $1`, [id])).toMatchObject([{ state: { seen: "yes" }, tries: { failed: 1 } }]);
    expect(await query(`SELECT 1 FROM "workflow_runs" WHERE "workflowId" = $1`, [id])).toEqual([]);
  });

  it("[TC-PDAUTO-656] a row that remembers nothing gives way before a young one that does, and the rows go with the workflow", async () => {
    const id = await workflow();
    await query(
      `INSERT INTO "workflow_issues" ("workflowId", "subjectKey", "organizationId", "state") SELECT $1, 'OLD-' || n, $2, CASE WHEN n = 5 THEN '{}'::jsonb ELSE '{"watch":"x"}'::jsonb END FROM generate_series(1, $3::int) n`,
      [id, ORG, ISSUE_STATE_LIMITS.issues],
    );
    const competing = await Promise.allSettled([1, 2].map((number) => memory(number - 1).write(to(id, "OPS-" + number), { values: { watch: "y" }, cleared: [] })));
    expect(competing.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await query(`SELECT count(*)::int AS "count", bool_or("subjectKey" = 'OLD-5') AS "empty" FROM "workflow_issues" WHERE "workflowId" = $1`, [id])).toEqual([{ count: ISSUE_STATE_LIMITS.issues, empty: false }]);
    const full = await memory(0).write(to(id, "OPS-3"), { values: { watch: "y" }, cleared: [] }).then(() => null, (error: unknown) => error);
    expect(full).toMatchObject({ code: "SUBJECT_STATE_FULL" });
    await query(`DELETE FROM "workflows" WHERE "id" = $1`, [id]);
    expect(await query(`SELECT 1 FROM "workflow_issues" WHERE "workflowId" = $1`, [id])).toEqual([]);
  }, 30_000);
});
