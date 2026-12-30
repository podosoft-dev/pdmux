import { describe, expect, it } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import { DatabaseError } from "pg";
import { QueryFailedError } from "typeorm";

import { publicToolError, withPublicToolErrors } from "./tool-errors";

const driverError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

describe("[TC-PDFLOW-528] a tool caller's NUL that the database refused is 400 TEXT_NOT_STORABLE", () => {
  it("maps 22021 and 22P05, wrapped or not", () => {
    for (const state of ["22021", "22P05"]) {
      expect(publicToolError(new QueryFailedError("SELECT 1", [], driverError(state, "refused")))).toMatchObject({ code: "TEXT_NOT_STORABLE", statusCode: 400 });
    }
    expect(publicToolError(new QueryFailedError("SELECT 1", [], driverError("23505", "dup")))).toMatchObject({ code: "INTERNAL_ERROR" });
  });
});

describe("[TC-PDMCP-085] the error a tool caller reads", () => {
  it("is the REST envelope's for the database", () => {
    const malformed = publicToolError(new QueryFailedError("SELECT 1", [], driverError("22P02", "invalid input syntax for type uuid")));
    expect(malformed).toMatchObject({ code: "VALIDATION_ERROR", message: "Invalid input value", statusCode: 400 });

    const gone = publicToolError(new QueryFailedError("SELECT 1", [], driverError("ECONNREFUSED", "connect ECONNREFUSED")));
    expect(gone).toMatchObject({ code: "DATABASE_UNAVAILABLE", statusCode: 503 });

    const other = publicToolError(new QueryFailedError("SELECT 1", [], driverError("42703", 'column "secret" does not exist')));
    expect(other).toMatchObject({ code: "INTERNAL_ERROR", message: "Internal server error", statusCode: 500 });
  });

  it("finds a database error wrapped as the cause of another", () => {
    const wrapped = new Error("load failed", {
      cause: new QueryFailedError("SELECT 1", [], driverError("22P02", "invalid input syntax for type uuid")),
    });
    expect(publicToolError(wrapped)).toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("leaves an application error and a coded domain error as they are", () => {
    const app = new AppException("RUN_NOT_FOUND", "Run not found", 404);
    expect(publicToolError(app)).toBe(app);
    const tracker = Object.assign(new Error("GitHub answered 401"), { code: "TRACKER_UNAUTHORIZED" });
    expect(publicToolError(tracker)).toBe(tracker);
  });
});

describe("[TC-PDMCP-494] an error of the pg driver names no table to a tool caller", () => {
  const text = 'relation "member" does not exist';
  const fields = { severity: "ERROR", code: "42P01" };

  it("is INTERNAL_ERROR from this copy of the driver, from another one, and wrapped", () => {
    const own = Object.assign(new DatabaseError(text, 100, "error"), fields);
    const otherCopy = Object.assign(new Error(text), { name: "error", length: 100 }, fields);
    for (const error of [own, otherCopy, new Error("load failed", { cause: own })]) {
      const answered = publicToolError(error);
      expect(answered).toMatchObject({ code: "INTERNAL_ERROR", message: "Internal server error", statusCode: 500 });
      expect(String(answered)).not.toContain("member");
    }
  });

  it("does not take a coded error of another kind for one", () => {
    const system = Object.assign(new Error("resource busy"), { code: "EBUSY" });
    expect(publicToolError(system)).toBe(system);
  });
});

describe("[TC-PDMCP-522] a save the database refused says nothing of the database", () => {
  // What each driver says of a refused save: tables, columns, constraints and the values themselves.
  const SECRET = "person@example.com";
  const refusals: Array<[string, string]> = [
    ["23505", `duplicate key value violates unique constraint "UQ_host_label": Key (label)=(${SECRET}) already exists.`],
    ["23503", `insert or update on table "host" violates foreign key constraint "FK_host_owner"`],
    ["23502", `null value in column "ownerId" of relation "host" violates not-null constraint`],
    ["23514", `new row for relation "host" violates check constraint "CHK_host_kind"`],
    ["22001", "value too long for type character varying(64)"],
  ];
  const said = (code: string, message: string): Array<[string, Error]> => {
    const fields = { severity: "ERROR", code, detail: `Failing row contains (${SECRET}).`, table: "host" };
    const sqlite = Object.assign(new Error(`UNIQUE constraint failed: host.label (${SECRET})`), { name: "SQLiteError", code: "SQLITE_CONSTRAINT_UNIQUE" });
    return [
      ["TypeORM", new QueryFailedError(`INSERT INTO "host" VALUES ($1)`, [SECRET], driverError(code, message))],
      ["TypeORM over SQLite", new QueryFailedError(`INSERT INTO "host" VALUES (?)`, [SECRET], sqlite)],
      ["the sign-in side's driver", Object.assign(new DatabaseError(message, 100, "error"), fields)],
      ["that driver, wrapped", new Error(message, { cause: Object.assign(new DatabaseError(message, 100, "error"), fields) })],
    ];
  };

  it("answers a plain 500 whichever driver refused, with nothing of it in any field", async () => {
    for (const [code, message] of refusals) {
      for (const [driver, error] of said(code, message)) {
        const gateway = withPublicToolErrors({ save: async (): Promise<never> => { throw error; } });
        const answered: unknown = await gateway.save().catch((failure: unknown) => failure);
        expect(answered, `${driver} ${code}`).toMatchObject({ code: "INTERNAL_ERROR", message: "Internal server error", statusCode: 500 });
        const all = `${Bun.inspect(answered, { depth: 10 })} ${JSON.stringify(answered)}`;
        for (const word of [SECRET, message, "INSERT", "constraint", "UQ_host", "Failing row"]) expect(all, `${driver} ${code}`).not.toContain(word);
      }
    }
  });
});

describe("[TC-PDMCP-085] the wrapped gateway", () => {
  class Gateway {
    readonly label = "fleet";
    private readonly prefix = "run:";
    async read(id: string): Promise<string> {
      return `${this.prefix}${id}`;
    }
    async broken(): Promise<never> {
      throw new QueryFailedError("SELECT 1", [], driverError("22P02", "invalid input syntax for type uuid"));
    }
    brokenNow(): never {
      throw new QueryFailedError("SELECT 1", [], driverError("22P02", "invalid input syntax for type uuid"));
    }
  }

  it("calls the method on the gateway and returns what it returns", async () => {
    const gateway = withPublicToolErrors(new Gateway());
    expect(await gateway.read("x")).toBe("run:x");
    expect(gateway.label).toBe("fleet");
  });

  it("maps a rejection and a synchronous throw alike", async () => {
    const gateway = withPublicToolErrors(new Gateway());
    await expect(gateway.broken()).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(() => gateway.brokenNow()).toThrow(AppException);
  });
});
