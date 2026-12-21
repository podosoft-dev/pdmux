import { describe, expect, it } from "bun:test";
import { Database as SqliteDatabase } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MigrationInterface, QueryRunner } from "typeorm";
import {
  inSqliteMigrationTransaction,
  revertLatestSqliteMigration,
  runSqliteMigrations,
  type SqliteMigrationDefinition,
} from "./sqlite-migrator";

class CreateExample1000 implements MigrationInterface {
  name = "CreateExample1000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE TABLE "example" ("id" text PRIMARY KEY)');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "example"');
  }
}

const definitions: readonly SqliteMigrationDefinition[] = [
  { timestamp: 1_000, migration: new CreateExample1000() },
];

describe("SQLite migrator", () => {
  it("runs each migration once and records it atomically", async () => {
    const database = new SqliteDatabase(":memory:");
    try {
      await expect(runSqliteMigrations(database, definitions)).resolves.toEqual(["CreateExample1000"]);
      await expect(runSqliteMigrations(database, definitions)).resolves.toEqual([]);
      expect(database.query<{ count: number }, []>('SELECT count(*) AS "count" FROM "migrations"').get()?.count).toBe(1);
      expect(database.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name = 'example'").get()?.name).toBe("example");
    } finally {
      database.close();
    }
  });

  it("reverts the latest applied migration", async () => {
    const database = new SqliteDatabase(":memory:");
    try {
      await runSqliteMigrations(database, definitions);
      await expect(revertLatestSqliteMigration(database, definitions)).resolves.toBe(true);
      expect(database.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name = 'example'").get()).toBeNull();
      await expect(revertLatestSqliteMigration(database, definitions)).resolves.toBe(false);
    } finally {
      database.close();
    }
  });

  it("commits once nobody reads a file that is not in WAL mode yet, without running the step again", async () => {
    const root = mkdtempSync(join(tmpdir(), "sqlite-migrator-"));
    const open = (): SqliteDatabase => new SqliteDatabase(join(root, "app.sqlite"), { create: true });
    const [database, reader] = [open(), open()];
    let stopReading: ReturnType<typeof setTimeout> | undefined;
    try {
      database.run('CREATE TABLE "example" ("id" text PRIMARY KEY)');
      let steps = 0;
      await inSqliteMigrationTransaction(database, () => {
        steps += 1;
        database.run(`INSERT INTO "example" VALUES ('${steps}')`);
        reader.run("BEGIN");
        reader.query('SELECT * FROM "example"').all();
        stopReading = setTimeout(() => reader.run("COMMIT"), 50);
      });
      expect(steps).toBe(1);
      expect(reader.query<{ id: string }, []>('SELECT * FROM "example"').all()).toEqual([{ id: "1" }]);
    } finally {
      clearTimeout(stopReading);
      database.close();
      reader.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies each migration once when two commands run at the same time", async () => {
    const root = mkdtempSync(join(tmpdir(), "sqlite-migrator-"));
    const open = (): SqliteDatabase => new SqliteDatabase(join(root, "app.sqlite"), { create: true });
    const [first, second] = [open(), open()];
    // Waits inside its transaction, as a migration that does more than one step.
    const slow = (timestamp: number, table: string): SqliteMigrationDefinition => ({
      timestamp,
      migration: {
        name: `Create${table}`,
        up: async (runner: QueryRunner): Promise<void> => {
          await runner.query(`CREATE TABLE "${table}" ("id" text)`);
          await Bun.sleep(20);
        },
        down: async (): Promise<void> => undefined,
      },
    });
    const both = [slow(1, "one"), slow(2, "two"), slow(3, "three")];
    try {
      const ran = await Promise.all([runSqliteMigrations(first, both), runSqliteMigrations(second, both)]);
      expect(ran.flat().sort()).toEqual(["Createone", "Createthree", "Createtwo"]);
      expect(first.query<{ name: string }, []>('SELECT "name" FROM "migrations" ORDER BY "id"').all())
        .toEqual([{ name: "Createone" }, { name: "Createtwo" }, { name: "Createthree" }]);
    } finally {
      first.close();
      second.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
