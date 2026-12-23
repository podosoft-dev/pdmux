import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";

import { APP_ENTITIES } from "../database/entities";
import { issueHarness, ORG, OWNER, type IssueHarness, type Json } from "./issue-flow.fixture";
import { FIND, HOLD, said, scheduled } from "./schedule-fill.fixture";
import { firingId, NoRoom, recordIfRoom } from "./schedule-fill";
import { Workflow, WorkflowRun } from "./workflow.entity";

/**
 * `fill` of a schedule on a real PostgreSQL, where two starts really overlap and a refused insert ends its transaction. Runs when
 * `PDMUX_TEST_POSTGRES_URL` names a server; it makes a database of its own and drops it after.
 */
const SERVER = process.env.PDMUX_TEST_POSTGRES_URL ?? "";
const NAME = `pdmux_fill_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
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

const flow = (extra: Json): Json => scheduled([{ ...FIND, config: { ...FIND.config, connection: "github" } }, HOLD], { fill: true, ...extra });

async function server(issues: number): Promise<IssueHarness> {
  // Every test has an owner's limit of its own to fill.
  await db!.getRepository(WorkflowRun).update({ status: "running" }, { status: "cancelled" });
  await db!.getRepository(WorkflowRun).update({ status: "queued" }, { status: "cancelled" });
  const h = await issueHarness({ db: db! });
  for (let number = 1; number <= issues; number++) h.github.add(number, h.clock.now - 86_400_000 + number * 1_000);
  return h;
}

async function fired(h: IssueHarness, raw: Json): Promise<string[]> {
  const { id } = await h.service.create(ORG, OWNER, raw);
  await h.engine.start({ workflowId: id, scheduled: true });
  await h.settle();
  return said(await db!.getRepository(WorkflowRun).findBy({ workflowId: id }));
}

/** Asks for the `turn`th run of a firing as a run of it does. */
async function next(h: IssueHarness, workflowId: string, minute: string, turn: number, limits: { maxRuns: number; owner: number }): Promise<string> {
  const runs = db!.getRepository(WorkflowRun);
  const workflow = await db!.getRepository(Workflow).findOneByOrFail({ id: workflowId });
  return h.engine.createRun({ workflow, trigger: "schedule", inputs: {}, triggerData: { firedAt: minute }, deliveryId: firingId({ minute, turn }), startedBy: null, record: (row) => recordIfRoom(runs, row, limits) })
    .then(({ duplicate }) => (duplicate ? "there" : "made"), (error: unknown) => (error instanceof NoRoom ? "full" : Promise.reject(error)));
}
const minuteOf = (n: number): string => new Date(Date.parse("2026-12-20T00:00:00Z") + n * 60_000).toISOString();

describe.skipIf(!SERVER)("a schedule that fills the free places, on PostgreSQL", () => {
  it("[TC-PDAUTO-770] goes on until no issue is left", async () => {
    expect(await fired(await server(3), flow({}))).toEqual(["1 running", "2 running", "3 running", "- succeeded"]);
  }, 30_000);

  it("[TC-PDAUTO-771] stops at maxRuns and at the owner's five", async () => {
    expect(await fired(await server(9), flow({ maxRuns: 2 }))).toEqual(["1 running", "2 running"]);
    expect(await fired(await server(9), flow({}))).toEqual([1, 2, 3, 4, 5].map((number) => `${number} running`));
  }, 30_000);

  it("[TC-PDAUTO-771] firings that go on at the same moment do not take more places than there are", async () => {
    const h = await server(0);
    const { id } = await h.service.create(ORG, OWNER, flow({}));
    const { id: other } = await h.service.create(ORG, OWNER, flow({}));
    const answers = await Promise.all(Array.from({ length: 8 }, (_, n) => next(h, id, minuteOf(n), 2, { maxRuns: 3, owner: 50 })));
    expect(answers.filter((one) => one === "made")).toHaveLength(3);
    expect(answers.filter((one) => one === "full")).toHaveLength(5);
    const both = await Promise.all(Array.from({ length: 8 }, (_, n) => next(h, n % 2 ? id : other, minuteOf(20 + n), 2, { maxRuns: 50, owner: 5 })));
    expect(both.filter((one) => one === "made")).toHaveLength(2);
  }, 30_000);

  it("[TC-PDAUTO-772] one turn asked for eight times at once is one run", async () => {
    const h = await server(0);
    const { id } = await h.service.create(ORG, OWNER, flow({}));
    const answers = await Promise.all(Array.from({ length: 8 }, () => next(h, id, minuteOf(50), 2, { maxRuns: 50, owner: 50 })));
    expect(answers.sort()).toEqual(["made", ...Array<string>(7).fill("there")]);
    expect(await db!.getRepository(WorkflowRun).countBy({ workflowId: id })).toBe(1);
  }, 30_000);
});
