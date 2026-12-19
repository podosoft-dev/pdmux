import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { MuxSession } from "@pdmux/protocol";
import { DataSource, type DataSourceOptions } from "typeorm";

import { ClaimsService } from "../src/claims/claims.service";
import { WorkClaim } from "../src/claims/work-claim.entity";
import { createAppDataSource, createDataSourceOptions } from "../src/database/app-data-source";
import { Host } from "../src/hosts/host.entity";
import { AddClaimLifetime1797400800000 } from "../src/migrations/1797400800000-AddClaimLifetime";

/**
 * A claim's renewal on PostgreSQL, whose times carry microseconds that a JavaScript date drops: the condition on the
 * end that was read has to match there too, and the time the claim was set has to stay exactly as it is.
 * Run by `bun run test:migrations` against its own PostgreSQL; it makes a database of its own.
 */
if (process.env.PDMUX_MIGRATION_TEST_ISOLATED !== "1" || process.env.POSTGRES_HOST !== "127.0.0.1") {
  throw new Error("Run this fixture only through bun run test:migrations: it needs the gate's throwaway PostgreSQL");
}
setDefaultTimeout(120_000);

const ORG = "org-a";
const HOST = { id: randomUUID(), organizationId: ORG, label: "build-1" };
const REF = { hostId: HOST.id, backend: "tmux" as const, sessionKey: "$3" };
const sessions: MuxSession[] = [{ name: "w3", tmuxId: "$3", attached: 0, windows: 1, activity: { state: "busy", source: "hook" } }];
const clock = { now: Date.now() };
let db: DataSource;

beforeAll(async () => {
  const base = createDataSourceOptions(process.env) as DataSourceOptions & { database?: string };
  const name = `pdmux_claim_lifetime_${randomUUID().replaceAll("-", "")}`;
  const admin = new DataSource({ ...base, entities: [], migrations: [] } as DataSourceOptions);
  await admin.initialize();
  await admin.query(`CREATE DATABASE "${name}"`);
  await admin.destroy();
  const child = Bun.spawn([process.execPath, "scripts/run-migrations.mjs"], { cwd: join(__dirname, ".."), env: { ...process.env, POSTGRES_DB: name }, stdout: "pipe", stderr: "pipe" });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`The migrations did not apply (${code}): ${stderr.slice(-2_000)}`);
  db = await createAppDataSource({ ...base, database: name } as DataSourceOptions).initialize();
  await db.getRepository(Host).insert(HOST);
});
afterAll(async () => {
  await db?.destroy();
});

const service = (): ClaimsService => new ClaimsService(
  db.getRepository(WorkClaim),
  { get: async () => ({ id: HOST.id, label: HOST.label, lastHeartbeat: { sessions } }), labels: async () => new Map([[HOST.id, HOST.label]]) },
  { publishClaimsChanged: () => undefined }, null, () => clock.now,
);
/** The row as PostgreSQL writes it, to the microsecond. */
const stored = async (): Promise<{ updatedAt: string; expiresAt: Date; ttlSec: number | null; revision: number }> =>
  ((await db.query(`SELECT "updatedAt"::text AS "updatedAt", "expiresAt", "ttlSec", "revision" FROM "work_claims"`)) as never[])[0]!;

describe("[TC-PDCOORD-167] a renewal on PostgreSQL", () => {
  it("[TC-PDCOORD-167] moves the end by the claim's own lifetime and leaves the time it was set to the microsecond", async () => {
    await service().set(ORG, REF, { repo: "org/app", stage: "implement", ttlSec: 600 });
    const before = await stored();
    expect([before.ttlSec, before.revision]).toEqual([600, 1]);
    clock.now += 360_000;
    await service().noteHeartbeat(HOST.id, sessions);
    const after = await stored();
    expect(after.expiresAt.getTime()).toBe(clock.now + 600_000);
    expect([after.updatedAt, after.revision]).toEqual([before.updatedAt, 1]);
  });
});

describe("[TC-PDCOORD-165] the lifetime's migration on PostgreSQL", () => {
  it("[TC-PDCOORD-165] goes down and up again: the claims there are stay, with the default lifetime", async () => {
    const column = async (): Promise<number> => ((await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'work_claims' AND column_name = 'ttlSec'`)) as unknown[]).length;
    const runner = db.createQueryRunner();
    try {
      await new AddClaimLifetime1797400800000().down(runner);
      expect(await column()).toBe(0);
      await new AddClaimLifetime1797400800000().up(runner);
    } finally {
      await runner.release();
    }
    expect(await column()).toBe(1);
    expect((await stored()).ttlSec).toBeNull();
    clock.now += 10_000;
    await service().noteHeartbeat(HOST.id, sessions);
    // Less than 12 of the default 24 hours are left, so the first beat after the upgrade renews it.
    expect((await stored()).expiresAt.getTime()).toBe(clock.now + 86_400_000);
  });
});
