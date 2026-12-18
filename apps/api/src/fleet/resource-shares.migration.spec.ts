import { describe, expect, it } from "bun:test";
import type { QueryRunner } from "typeorm";
import { getMetadataArgsStorage } from "typeorm";
import { AddResourceShares1797400300000 } from "../migrations/1797400300000-AddResourceShares";
import { ResourceShare } from "./resource-share.entity";

function recordingRunner(queries: string[]): QueryRunner {
  return { query: (sql: string): Promise<unknown[]> => { queries.push(sql); return Promise.resolve([]); } } as unknown as QueryRunner;
}

describe("resource_shares migration", () => {
  it("[TC-PDTEAM-166] creates the share table with one row per resource and team, and drops it again", async () => {
    const up: string[] = [];
    await new AddResourceShares1797400300000().up(recordingRunner(up));
    const sql = up.join("\n");
    expect(sql).toContain('CREATE TABLE "resource_shares"');
    // A share goes with what it names.
    for (const target of ['REFERENCES "hosts" ("id") ON DELETE CASCADE', 'REFERENCES "workflows" ("id") ON DELETE CASCADE', 'REFERENCES "team" ("id") ON DELETE CASCADE', 'REFERENCES "user" ("id") ON DELETE CASCADE']) {
      expect(sql).toContain(target);
    }
    // Bound to the owner's membership: when it goes the share stays, unbound, until its end is logged.
    expect(sql).toContain('"ownerTeamMemberId" text,');
    expect(sql).toContain('REFERENCES "teamMember" ("id") ON DELETE SET NULL');
    // A host never holds run and a workflow never operate.
    expect(sql).toContain(`"resourceType" = 'workflow' AND "workflowId" IS NOT NULL AND "hostId" IS NULL AND "sessionKey" IS NULL AND "level" IN ('view', 'run')`);

    // The desktop's SQLite schema comes from the entity, so its index names must be the migration's.
    const declared = getMetadataArgsStorage().indices.filter((index) => index.target === ResourceShare).map((index) => index.name).sort();
    const created = [...sql.matchAll(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/g)].map((match) => match[1]).sort();
    expect(declared).toEqual(created);
    expect(created).toEqual(["IDX_resource_shares_host_team", "IDX_resource_shares_session_team", "IDX_resource_shares_team", "IDX_resource_shares_workflow_team"]);

    const down: string[] = [];
    await new AddResourceShares1797400300000().down(recordingRunner(down));
    expect(down).toEqual(['DROP TABLE "resource_shares"']);
  });
});
