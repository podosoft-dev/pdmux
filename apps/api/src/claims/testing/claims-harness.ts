import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MuxSession } from "@pdmux/protocol";
import { In, type DataSource } from "typeorm";

import { AppException } from "../../common/app-exception";
import { createAppDataSource } from "../../database/app-data-source";
import { APP_ENTITIES } from "../../database/entities";
import { BunSqliteDatabaseAdapter } from "../../database/sqlite-driver";
import { Host } from "../../hosts/host.entity";
import type { PdmuxNotice } from "../../notifications/pdmux-notices";
import { ClaimsService, type ClaimCompare } from "../claims.service";
import { WorkClaim } from "../work-claim.entity";

export const ORG = "org-a";
export const OTHER_ORG = "org-b";
export const HOST_A = "11111111-1111-4111-8111-111111111111";
export const HOST_B = "22222222-2222-4222-8222-222222222222";
/** A host of the other organization. */
export const HOST_X = "33333333-3333-4333-8333-333333333333";

export const NATIVE_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const NATIVE_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/** A tmux session as a heartbeat lists it. */
export const tmux = (tmuxId: string, name = `s${tmuxId.slice(1)}`): MuxSession => ({ name, tmuxId, attached: 0, windows: 1 });
/** A native session as a heartbeat lists it. */
export const native = (sessionId: string, name = "agent"): MuxSession => ({ name, backend: "native", sessionId, attached: 0, windows: 1 });

export interface ClaimsHarness {
  db: DataSource;
  service: ClaimsService;
  clock: { now: number };
  /** Every `claims.changed` the service published, by scope. */
  published: string[];
  notices: PdmuxNotice[];
  /** Stores a host's last heartbeat, as the ingest does before the service hears it. */
  report(hostId: string, sessions: MuxSession[]): Promise<void>;
  rows(): Promise<WorkClaim[]>;
  /** The service of a server that started again, over the same database. */
  again(): ClaimsService;
  close(): Promise<void>;
}

/**
 * A `ClaimsService` over a real SQLite database with every entity, three hosts (two in
 * `ORG`, one in `OTHER_ORG`) and a hosts lookup that answers like `HostsService.get`: a
 * host of another organization is not found.
 */
export async function claimsHarness(options: { notices?: boolean; compare?: ClaimCompare } = {}): Promise<ClaimsHarness> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-claims-test-"));
  const db = createAppDataSource({
    type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: join(root, "test.sqlite"),
    entities: APP_ENTITIES, synchronize: true,
  });
  await db.initialize();
  const hosts = db.getRepository(Host);
  await hosts.insert([
    { id: HOST_A, organizationId: ORG, label: "build-01" },
    { id: HOST_B, organizationId: ORG, label: "build-02" },
    { id: HOST_X, organizationId: OTHER_ORG, label: "elsewhere" },
  ]);
  const clock = { now: Date.parse("2026-12-14T00:00:00Z") };
  const published: string[] = [];
  const notices: PdmuxNotice[] = [];
  const make = (): ClaimsService => new ClaimsService(
    db.getRepository(WorkClaim),
    {
      async get(organizationId, hostId) {
        const host = await hosts.findOne({ where: { id: hostId, organizationId } });
        if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return host;
      },
      async labels(ids) {
        if (ids.length === 0) return new Map();
        const rows = await hosts.find({ where: { id: In([...ids]) } });
        return new Map(rows.map((row) => [row.id, row.label]));
      },
    },
    { publishClaimsChanged: (scope) => published.push(scope) },
    options.notices === false ? null : { emit: async (notice) => { notices.push(notice); } },
    () => clock.now,
    options.compare,
  );
  return {
    db, service: make(), again: make, clock, published, notices,
    async report(hostId, sessions) {
      await hosts.update({ id: hostId }, { lastHeartbeat: { ts: Math.floor(clock.now / 1000), sessions } as never });
    },
    rows: () => db.getRepository(WorkClaim).find({ order: { repoKey: "ASC", ownerName: "ASC" } }),
    async close() {
      await db.destroy();
      await rm(root, { recursive: true, force: true });
    },
  };
}
