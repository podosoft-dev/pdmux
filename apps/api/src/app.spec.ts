import { SQL } from "bun";
import { describe, expect, it, mock, type Mock } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia, status, t } from "elysia";
import { QueryFailedError } from "typeorm";
import {
  cachedOpenApiDocument,
  renderError,
  responseStatus,
  setRetryAfter,
  UNAVAILABLE_RETRY_AFTER_SECONDS,
  type ErrorResponseState,
  type OpenApiDocumentLoader,
} from "./app";
import type { OpenApiContribution } from "./core/services";

function baseSpec(): Response {
  return Response.json({ openapi: "3.1.0", paths: { "/health": { get: {} } } });
}

function source(options: {
  contributions: () => OpenApiContribution[];
  routeCount?: () => number;
  base?: () => Response;
}): { base: Mock<() => Promise<Response>>; load: OpenApiDocumentLoader } {
  const base = mock(async () => (options.base ?? baseSpec)());
  const load = cachedOpenApiDocument({
    routeCount: options.routeCount ?? (() => 1),
    base,
    contributions: async () => options.contributions(),
  });
  return { base, load };
}

describe("cachedOpenApiDocument", () => {
  it("reuses the merged document while the inputs are unchanged", async () => {
    const auth = { document: { paths: { "/sign-in": { post: {} } } }, pathPrefix: "/api/auth" };
    const { base, load } = source({ contributions: () => [{ ...auth }] });

    const first = await load();
    const second = await load();

    expect(second).toBe(first);
    expect(first).toMatchObject({
      paths: { "/health": { get: {} }, "/api/auth/sign-in": { post: {} } },
    });
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("rebuilds when a contributor returns a new document", async () => {
    let auth: OpenApiContribution = {
      document: { paths: { "/sign-in": { post: {} } } },
      pathPrefix: "/api/auth",
    };
    const { base, load } = source({ contributions: () => [auth] });

    await load();
    auth = { document: { paths: { "/passkey": { post: {} } } }, pathPrefix: "/api/auth" };
    const rebuilt = await load();

    expect(rebuilt).toMatchObject({ paths: { "/api/auth/passkey": { post: {} } } });
    expect(rebuilt).not.toHaveProperty(["paths", "/api/auth/sign-in"]);
    expect(base).toHaveBeenCalledTimes(2);
  });

  it("rebuilds when routes are added", async () => {
    let routes = 1;
    const { base, load } = source({ contributions: () => [], routeCount: () => routes });

    await load();
    routes = 2;
    await load();

    expect(base).toHaveBeenCalledTimes(2);
  });

  it("returns a failed base response without caching it", async () => {
    let fail = true;
    const { base, load } = source({
      contributions: () => [],
      base: () => fail ? Response.json({ success: false }, { status: 503 }) : baseSpec(),
    });

    const failed = await load();
    fail = false;
    const recovered = await load();

    if (!(failed instanceof Response)) throw new Error("Expected the failed base response");
    expect(failed.status).toBe(503);
    expect(recovered).toMatchObject({ openapi: "3.1.0" });
    expect(base).toHaveBeenCalledTimes(2);
  });
});

describe("setRetryAfter", () => {
  it("tells clients when to retry", () => {
    const headers: Record<string, string | number> = {};
    setRetryAfter(headers);
    expect(headers).toEqual({ "retry-after": String(UNAVAILABLE_RETRY_AFTER_SECONDS) });
  });

  it("keeps a value the failing code already set, in any letter case", () => {
    const headers: Record<string, string | number> = { "Retry-After": "7" };
    setRetryAfter(headers);
    expect(headers).toEqual({ "Retry-After": "7" });
  });
});

describe("renderError", () => {
  it("puts an AppException's details in the envelope", () => {
    const set = { headers: {} as Record<string, string | number>, status: undefined as number | string | undefined };
    const details = { fields: [{ path: "email", code: "taken" }] };
    const body = renderError("UNKNOWN", new AppException("SIGNUP_INVALID", "Invalid sign-up", 422, details), "/signup", set);
    expect(set.status).toBe(422);
    expect(body.error).toMatchObject({ code: "SIGNUP_INVALID", statusCode: 422, path: "/signup", details });
    expect(renderError("UNKNOWN", new AppException("GONE", "Gone", 410), "/x", set).error).not.toHaveProperty("details");
  });

  it("hides the message of an unexpected error", () => {
    const set = { headers: {} as Record<string, string | number>, status: undefined as number | string | undefined };
    expect(renderError("UNKNOWN", new Error("secret detail"), "/x", set).error).toMatchObject({
      code: "INTERNAL_ERROR",
      message: "Internal server error",
      statusCode: 500,
    });
  });
});

describe("responseStatus", () => {
  it("logs the status of a Response a handler returned", () => {
    expect(responseStatus(new Response(null, { status: 404 }), 200)).toBe(404);
  });

  it("uses Elysia's status for any other value", () => {
    expect(responseStatus({ ok: true }, 201)).toBe(201);
    expect(responseStatus(undefined, undefined)).toBe(200);
  });
});

/** The error handler createApp() installs. */
function appWithErrors() {
  return new Elysia().onError(({ code, error, path, set }) => renderError(code, error, path, set));
}

function frame(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + body.length);
  out[0] = type.charCodeAt(0);
  new DataView(out.buffer).setInt32(1, 4 + body.length);
  out.set(body, 5);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * A PostgreSQL server that accepts the connection and answers every query with
 * the error PostgreSQL 16 sends for `x` compared with a uuid column, so Bun SQL
 * builds its real error from the wire.
 */
function postgresRefusingUuid(): { url: string; stop: () => void } {
  const text = new TextEncoder();
  const int32 = (value: number): Uint8Array => {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setInt32(0, value);
    return bytes;
  };
  const ready = frame("Z", text.encode("I"));
  const refusal = frame("E", text.encode('SERROR\0VERROR\0C22P02\0Minvalid input syntax for type uuid: "x"\0\0'));
  const server = Bun.listen<{ started: boolean; pending: Uint8Array }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = { started: false, pending: new Uint8Array() };
      },
      data(socket, chunk) {
        socket.data.pending = concat(socket.data.pending, chunk);
        for (;;) {
          const bytes = socket.data.pending;
          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          if (!socket.data.started) {
            // SSLRequest or StartupMessage: a length and a code, no type byte.
            if (bytes.length < 8 || bytes.length < view.getInt32(0)) return;
            socket.data.pending = bytes.slice(view.getInt32(0));
            if (view.getInt32(4) === 80877103) {
              socket.write(text.encode("N"));
              continue;
            }
            socket.data.started = true;
            socket.write(concat(frame("R", int32(0)), frame("K", concat(int32(1), int32(2))), ready));
            continue;
          }
          if (bytes.length < 5 || bytes.length < view.getInt32(1) + 1) return;
          const type = String.fromCharCode(bytes[0] ?? 0);
          socket.data.pending = bytes.slice(view.getInt32(1) + 1);
          if (type === "S") socket.write(concat(refusal, ready));
          if (type === "X") socket.end();
        }
      },
    },
  });
  return { url: `postgres://podokit:podokit@127.0.0.1:${server.port}/podokit`, stop: () => server.stop(true) };
}

describe("errors of a request the client got wrong", () => {
  async function failed(response: Response): Promise<{ status: number; code: unknown; message: unknown; text: string }> {
    const text = await response.text();
    const body = JSON.parse(text) as { error: { code: unknown; message: unknown } };
    return { status: response.status, code: body.error.code, message: body.error.message, text };
  }

  it("answers a body that is not JSON with 400, not 500", async () => {
    const app = appWithErrors().put("/settings", ({ body }) => body, { body: t.Object({ name: t.String() }) });
    const response = await app.handle(new Request("http://localhost/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: '{"broken":',
    }));
    const result = await failed(response);
    expect(result).toMatchObject({ status: 400, code: "VALIDATION_ERROR", message: "Malformed request body" });
    expect(result.text).not.toContain("JSON");
  });

  it("names the field and the rule a body broke, and never echoes what was sent", async () => {
    const app = appWithErrors().post("/keys", ({ body }) => body, {
      body: t.Object({ name: t.String({ maxLength: 8 }), password: t.String() }),
    });
    const response = await app.handle(new Request("http://localhost/keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "a-name-too-long", password: "hunter2-secret" }),
    }));
    const result = await failed(response);
    expect(result).toMatchObject({
      status: 400,
      code: "VALIDATION_ERROR",
      message: 'Invalid body field "name": Expected string length less or equal to 8',
    });
    expect(result.text).not.toContain("hunter2-secret");
    expect(result.text).not.toContain("a-name-too-long");
  });

  it("keeps a schema's own error text", async () => {
    const app = appWithErrors().get("/page", ({ query }) => query, {
      query: t.Object({ size: t.Numeric({ maximum: 100, error: "size must be at most 100" }) }),
    });
    expect(await failed(await app.handle(new Request("http://localhost/page?size=500"))))
      .toMatchObject({ status: 400, code: "VALIDATION_ERROR", message: "size must be at most 100" });
  });

  it("answers a forged signed cookie with 400", async () => {
    const app = appWithErrors().get("/cookie", ({ cookie: { session } }) => session.value, {
      cookie: t.Cookie({ session: t.String() }, { secrets: "secret", sign: ["session"] }),
    });
    const response = await app.handle(new Request("http://localhost/cookie", { headers: { cookie: "session=forged.signature" } }));
    expect(await failed(response)).toMatchObject({ status: 400, code: "VALIDATION_ERROR", message: "Invalid cookie signature" });
  });

  it("keeps the client error a handler threw with status()", async () => {
    const app = appWithErrors().get("/taken", () => {
      throw status(409, "Name taken");
    });
    expect(await failed(await app.handle(new Request("http://localhost/taken"))))
      .toMatchObject({ status: 409, code: "CONFLICT", message: "Name taken" });
  });

  it("answers an id PostgreSQL cannot read as a uuid with 400 and no query text", async () => {
    const database = postgresRefusingUuid();
    const sql = new SQL(database.url, { max: 1, connectionTimeout: 2 });
    try {
      const app = appWithErrors().get("/items/:id", async ({ params }) =>
        sql`SELECT "id" FROM "item" WHERE "id" = ${params.id}`);
      const result = await failed(await app.handle(new Request("http://localhost/items/x")));
      expect(result).toMatchObject({ status: 400, code: "VALIDATION_ERROR", message: "Invalid input value" });
      expect(result.text).not.toContain("SELECT");
      expect(result.text).not.toContain("uuid");
    } finally {
      await sql.close();
      database.stop();
    }
  });

  it("answers the same through TypeORM and pg", () => {
    // pg's DatabaseError carries the SQLSTATE as `code`; QueryFailedError copies it.
    const driverError = Object.assign(new Error('invalid input syntax for type uuid: "x"'), { code: "22P02", severity: "ERROR" });
    const set: ErrorResponseState = { headers: {} };
    const body = renderError("UNKNOWN", new QueryFailedError('SELECT * FROM "item" WHERE "id" = $1', ["x"], driverError), "/items/x", set);
    expect(set.status).toBe(400);
    expect(body.error).toMatchObject({ code: "VALIDATION_ERROR", message: "Invalid input value" });
  });

  it("[TC-PDFLOW-527] answers a NUL the database refused as 400 TEXT_NOT_STORABLE, through Bun SQL and pg", () => {
    const bun = new SQL.PostgresError("invalid byte sequence", { code: "ERR_POSTGRES_SERVER_ERROR", errno: "22021" });
    const pg = new QueryFailedError('SELECT 1', ["x"], Object.assign(new Error("unsupported Unicode escape sequence"), { code: "22P05" }));
    for (const failure of [bun, pg]) {
      const set: ErrorResponseState = { headers: {} };
      const body = renderError("UNKNOWN", failure, "/workflows/runs", set);
      expect([set.status, body.error.code]).toEqual([400, "TEXT_NOT_STORABLE"]);
    }
  });

  it("leaves other query failures at 500", () => {
    const set: ErrorResponseState = { headers: {} };
    const duplicate = new SQL.PostgresError("duplicate key", { code: "ERR_POSTGRES_SERVER_ERROR", errno: "23505" });
    expect(renderError("UNKNOWN", duplicate, "/items", set).error.code).toBe("INTERNAL_ERROR");
    expect(set.status).toBe(500);
  });

  it("changes nothing for SQLite, which stores such a value without an error", async () => {
    const sql = new SQL(":memory:", { adapter: "sqlite" });
    try {
      await sql`CREATE TABLE "item" ("id" uuid PRIMARY KEY)`;
      expect(await sql`SELECT "id" FROM "item" WHERE "id" = ${"x"}`).toHaveLength(0);
      await sql`INSERT INTO "item" ("id") VALUES (${"x"})`;
      const duplicate: unknown = await sql`INSERT INTO "item" ("id") VALUES (${"x"})`.then(() => undefined, (error: unknown) => error);
      const set: ErrorResponseState = { headers: {} };
      expect(renderError("UNKNOWN", duplicate, "/items", set).error.code).toBe("INTERNAL_ERROR");
      expect(set.status).toBe(500);
    } finally {
      await sql.close();
    }
  });
});
