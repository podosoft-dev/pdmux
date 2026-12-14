import { describe, expect, it } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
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
