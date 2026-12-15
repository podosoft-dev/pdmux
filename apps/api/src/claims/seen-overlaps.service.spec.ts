import { afterEach, describe, expect, it } from "bun:test";
import "reflect-metadata";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoSnapshotSchema } from "@pdmux/protocol";
import type { DataSource } from "typeorm";
import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { GitBlobBufferService } from "../git/git-blob-buffer.service";
import { GitDetailService } from "../git/git-detail.service";
import { GitIngestService } from "../git/git-ingest.service";
import { RepoCommit } from "../git/repo-commit.entity";
import { RepoRef } from "../git/repo-ref.entity";
import { Repo } from "../git/repo.entity";
import { Host } from "../hosts/host.entity";
import { FakeStorage } from "../testing/fake-storage";
import { SeenOverlapsService } from "./seen-overlaps.service";

/**
 * Seen overlaps end to end on a real SQLite database: a host's report goes through the ingest (which checks the
 * address again and stores the working diff) and the answer is read back the way `GET /claims` reads it.
 */
const ORG = "org-a";
const HOSTS = { a: "11111111-1111-4111-8111-111111111111", b: "22222222-2222-4222-8222-222222222222", c: "44444444-4444-4444-8444-444444444444", x: "33333333-3333-4333-8333-333333333333" };
const NOW = Date.parse("2026-12-15T00:00:00Z");
const opened: { db: DataSource; root: string }[] = [];
afterEach(async () => {
  for (const { db, root } of opened.splice(0)) {
    await db.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "pdmux-seen-test-"));
  const db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "t.sqlite"), entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
  opened.push({ db, root });
  await db.getRepository(Host).insert([
    { id: HOSTS.a, organizationId: ORG, label: "build-01" },
    { id: HOSTS.b, organizationId: ORG, label: "build-02" },
    { id: HOSTS.c, organizationId: ORG, label: "build-03" },
    { id: HOSTS.x, organizationId: "org-b", label: "elsewhere" },
  ]);
  const details = new GitDetailService(new FakeStorage().asStorage());
  const ingest = new GitIngestService(db.getRepository(Repo), db.getRepository(RepoRef), db.getRepository(RepoCommit), details, new GitBlobBufferService());
  const seen = new SeenOverlapsService({
    repos: db.getRepository(Repo),
    hosts: db.getRepository(Host),
    workingDiff: (hostId, repoId) => details.getWorkingDiff(hostId, repoId),
    gitIntervalSec: async () => 120,
    now: () => NOW,
  });
  const report = (hostId: string, frame: { origin?: string | null; files: string[]; ageSec?: number; dropped?: number; branch?: string }) =>
    ingest.ingest(hostId, [repoSnapshotSchema.parse({
      path: `/home/dev/app-${hostId.slice(0, 4)}`, name: "app", ts: Math.floor(NOW / 1000) - (frame.ageSec ?? 10),
      head: { branch: frame.branch ?? "main", sha: "a".repeat(40) },
      uncommitted: { total: frame.files.length, files: [] },
      workingDiff: frame.files.length ? { unstaged: frame.files.map((path) => ({ path })), dropped: frame.dropped ?? 0 } : null,
      ...(frame.origin === undefined ? {} : { origin: frame.origin }),
    })]);
  return { db, seen, report };
}

describe("[TC-PDCOORD-112] the server stores the address it accepts and answers seen overlaps from fresh reports", () => {
  it("pairs two hosts of the organization by address, with hosts, branches and the same files", async () => {
    const { seen, report } = await setup();
    await report(HOSTS.a, { origin: "github.com/me/app", files: ["src/a.ts", "README.md"] });
    await report(HOSTS.b, { origin: "github.com/Me/App", files: ["src/a.ts"], branch: "feat" });
    // Another organization's checkout of the same repository is never compared.
    await report(HOSTS.x, { origin: "github.com/me/app", files: ["src/a.ts"] });
    expect(await seen.list(ORG, { gitContent: true })).toEqual({
      overlaps: [{
        repo: "github.com/me/app",
        a: { hostId: HOSTS.a, host: "build-01", name: "app", branch: "main" },
        b: { hostId: HOSTS.b, host: "build-02", name: "app", branch: "feat" },
        sameBranch: false, files: ["src/a.ts"], count: 1, countAtLeast: false,
      }],
      more: false,
      freshSec: 300,
    });
  });

  it("gives a read key the overlap without the address and the files", async () => {
    const { seen, report } = await setup();
    await report(HOSTS.a, { origin: "github.com/me/app", files: ["src/a.ts"] });
    await report(HOSTS.b, { origin: "github.com/me/app", files: ["src/a.ts"], dropped: 3 });
    const [overlap] = (await seen.list(ORG, { gitContent: false })).overlaps;
    expect(overlap).toMatchObject({ repo: null, files: null, count: 1, countAtLeast: true });
  });

  it("leaves out a stale report, a clean tree, an older agent and an address the server does not accept", async () => {
    const { seen, report, db } = await setup();
    await report(HOSTS.a, { origin: "github.com/me/app", files: ["src/a.ts"] });
    await report(HOSTS.b, { origin: "github.com/me/app", files: ["src/a.ts"], ageSec: 301 });
    await report(HOSTS.c, { origin: "github.com/me/app", files: [] });
    expect((await seen.list(ORG, { gitContent: true })).overlaps).toEqual([]);
    await report(HOSTS.b, { files: ["src/a.ts"] });
    expect((await seen.list(ORG, { gitContent: true })).overlaps).toEqual([]);
    await report(HOSTS.b, { origin: "https://user:token@github.com/me/app", files: ["src/a.ts"] });
    expect((await seen.list(ORG, { gitContent: true })).overlaps).toEqual([]);
    const stored = await db.getRepository(Repo).find({ where: { hostId: HOSTS.b }, select: { id: true, origin: true } });
    expect(stored.map((row) => row.origin)).toEqual([null]);
    await report(HOSTS.b, { origin: "github.com/me/app", files: ["src/a.ts"], ageSec: 299 });
    expect((await seen.list(ORG, { gitContent: true })).overlaps).toHaveLength(1);
  });

  it("never returns the address from a query that does not ask for it", async () => {
    const { db, report } = await setup();
    await report(HOSTS.a, { origin: "github.com/me/app", files: ["src/a.ts"] });
    const [row] = await db.getRepository(Repo).find({ where: { hostId: HOSTS.a } });
    expect(row).not.toHaveProperty("origin");
  });
});
