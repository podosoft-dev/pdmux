import { describe, expect, it } from "bun:test";
import type { DataSource } from "typeorm";
import { ReadinessService } from "../health/readiness.service";
import type { MigrationSet } from "./migration-files";
import { assertMigrationsApplied, initializeApplicationDataSource, SchemaNotCurrentError } from "./schema-readiness";

class FirstMigration1000 {
  name = "FirstMigration1000";
  up(): Promise<void> { return Promise.resolve(); }
  down(): Promise<void> { return Promise.resolve(); }
}

const built: MigrationSet = {
  directory: "dist/migrations",
  compiled: true,
  files: [{ file: "1000-FirstMigration.js", name: "FirstMigration1000" }],
};

type Source = Pick<DataSource, "options" | "migrations" | "query">;

/** A PostgreSQL ledger: absent (`null`) or the names it lists; every statement is kept. */
function ledgerSource(ledger: string[] | null, statements: string[] = []): Source {
  return {
    options: { type: "postgres" },
    migrations: [new FirstMigration1000()],
    query: <T>(statement: string): Promise<T> => {
      statements.push(statement);
      const rows = statement.includes("to_regclass")
        ? [{ present: ledger !== null }]
        : (ledger ?? []).map((name) => ({ name }));
      return Promise.resolve(rows as T);
    },
  };
}

function source(pending: boolean): Source {
  return ledgerSource(pending ? [] : ["FirstMigration1000"]);
}

describe("[TC-PDHOST-029] migration startup and readiness gate", () => {
  it("rejects a data source that loaded fewer migrations than the build lists", async () => {
    await expect(assertMigrationsApplied({ ...source(false), migrations: [] }, built))
      .rejects.toThrow("Loaded 0 of the 1 migrations");
    await expect(assertMigrationsApplied(source(false), { ...built, files: [] }))
      .rejects.toThrow("migration list is empty");
  });

  it("rejects an old schema and accepts an already migrated database", async () => {
    await expect(assertMigrationsApplied(source(true), built)).rejects.toThrow("pending migrations");
    await assertMigrationsApplied(source(false), built);
  });

  it("reports a missing migration as down rather than a healthy database connection", async () => {
    const readiness = new ReadinessService();
    readiness.register("pdmux-schema", () => assertMigrationsApplied(source(true), built));
    expect(await readiness.run()).toEqual({ "pdmux-schema": "down" });
  });

  it("closes the database connection when startup is refused", async () => {
    const calls: string[] = [];
    const candidate = {
      ...source(true),
      initialize: (): Promise<void> => { calls.push("initialize"); return Promise.resolve(); },
      destroy: (): Promise<void> => { calls.push("destroy"); return Promise.resolve(); },
    } as unknown as DataSource;
    await expect(initializeApplicationDataSource(candidate)).rejects.toThrow(SchemaNotCurrentError);
    expect(calls).toEqual(["initialize", "destroy"]);
  });

  it("does not run PostgreSQL schema checks on desktop SQLite", async () => {
    await assertMigrationsApplied({
      options: { type: "better-sqlite3", database: ":memory:" },
      migrations: [],
      query: (): Promise<never> => Promise.reject(new Error("Must not query PostgreSQL migrations")),
    });
  });
});

describe("[TC-PDADMIN-061] readiness on an empty database", () => {
  it("reports a missing ledger as pending without creating it", async () => {
    // The API and the worker check this while migrate:all creates the ledger on a first deploy.
    const statements: string[] = [];
    await expect(assertMigrationsApplied(ledgerSource(null, statements), built)).rejects.toThrow(SchemaNotCurrentError);
    expect(statements).toEqual([`SELECT to_regclass('"migrations"') IS NOT NULL AS "present"`]);
  });
});
