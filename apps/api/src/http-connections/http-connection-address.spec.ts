import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { DataSource, EntitySubscriberInterface } from "typeorm";
import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import type { HttpConnectionDto } from "./dto/http-connection.dto";
import { HttpConnection } from "./http-connection.entity";
import { HttpConnectionsService } from "./http-connections.service";

/**
 * A saved header value goes only to the address it was entered for. Over a real database, because
 * which columns a save writes, and when, is part of it.
 */

const ORG = "org-a";
const HOME = "https://tracker.example/api";
const AWAY = "https://elsewhere.example/api";
const input = (baseUrl: string, value?: string): HttpConnectionDto =>
  ({ name: "tracker", baseUrl, methods: ["GET"], headers: [{ name: "Authorization", ...(value === undefined ? {} : { value }) }] }) as HttpConnectionDto;

async function refusal(promise: Promise<unknown>): Promise<AppException> {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  if (error instanceof AppException) return error;
  throw error ?? new Error("expected a refusal");
}

let db: DataSource;
let connections: HttpConnectionsService;
let id: string;
beforeEach(async () => {
  process.env.BETTER_AUTH_SECRET ??= "http-connection-address-test-secret-of-32";
  db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: ":memory:", entities: [HttpConnection], synchronize: true });
  await db.initialize();
  connections = new HttpConnectionsService(db.getRepository(HttpConnection));
  id = (await connections.create(ORG, input(HOME, "for-home"))).id;
});
afterEach(async () => { await db.destroy(); });

const row = (): Promise<HttpConnection> => db.getRepository(HttpConnection).findOneByOrFail({ id });
const sent = async (): Promise<[string, string | undefined]> => {
  const found = await connections.resolveById(ORG, id);
  return [`${found.target.origin}${found.target.basePath}`, found.headers.Authorization];
};

describe("a connection's address and its saved header values", () => {
  it("[TC-PDMCP-199] another host, port, path or scheme refuses a header kept without a value, and the row stays as it was", async () => {
    const before = await row();
    for (const address of [AWAY, "https://tracker.example:8443/api", "https://tracker.example/api/v2", "https://tracker.example/API", "https://tracker.example", "http://tracker.example/api"]) {
      const error = await refusal(connections.update(ORG, id, { ...input(address), internal: true }));
      expect([address, error.code, error.details]).toEqual([address, "CONNECTION_INVALID", { problems: [{ field: "headers", code: "CONNECTION_HEADER_VALUE_REQUIRED" }] }]);
    }
    expect(await row()).toEqual(before);
  });

  it("[TC-PDMCP-199] the same address keeps the value however it is written, and a new value or no header moves it", async () => {
    for (const address of [`${HOME}/`, "https://TRACKER.example/api", "HTTPS://tracker.example:443/api//"]) {
      await connections.update(ORG, id, input(address));
      expect(await sent()).toEqual([HOME, "for-home"]);
    }
    await connections.update(ORG, id, input(AWAY, "for-away"));
    expect(await sent()).toEqual([AWAY, "for-away"]);
    await connections.update(ORG, id, { ...input(HOME), headers: [] });
    expect(await sent()).toEqual([HOME, undefined]);
  });

  it("[TC-PDMCP-204] a new value saved while the address moves never lands at the new address", async () => {
    await connections.update(ORG, id, input(AWAY, "for-away"));
    const moved = (await row()).headerSecret;
    await connections.update(ORG, id, input(HOME, "for-home"));
    // Between what the save of a new value read and what it writes, somebody moves the connection with a value of their own.
    let moves = 1;
    const between: EntitySubscriberInterface<HttpConnection> = {
      listenTo: () => HttpConnection,
      beforeUpdate: async ({ manager }) => {
        if (moves-- > 0) await manager.query(`UPDATE "http_connections" SET "baseUrl" = ?, "headerSecret" = ? WHERE "id" = ?`, [AWAY, moved, id]);
      },
    };
    db.subscribers.push(between);

    const error = await refusal(connections.update(ORG, id, input(HOME, "new-for-home")));
    expect([error.statusCode, error.code]).toEqual([409, "CONNECTION_CHANGED"]);
    expect(moves).toBe(0);
    expect(await sent()).toEqual([AWAY, "for-away"]);
    // Asked again, it is one change after the other.
    await connections.update(ORG, id, input(HOME, "new-for-home"));
    expect(await sent()).toEqual([HOME, "new-for-home"]);
  });

  it("[TC-PDMCP-204] a save is refused when only the address changed meanwhile, or only a value", async () => {
    let work: (() => Promise<unknown>) | null = null;
    const between: EntitySubscriberInterface<HttpConnection> = {
      listenTo: () => HttpConnection,
      beforeUpdate: async () => { const now = work; work = null; await now?.(); },
    };
    db.subscribers.push(between);
    const late = async (): Promise<string> => (await refusal(connections.update(ORG, id, { ...input(HOME), headers: (await row()).headerNames.map((name) => ({ name })), internal: true }))).code;

    work = () => connections.update(ORG, id, input(HOME, "newer"));
    expect(await late()).toBe("CONNECTION_CHANGED");
    expect(await sent()).toEqual([HOME, "newer"]);
    // Without headers there is no stored value to tell the two apart.
    await connections.update(ORG, id, { ...input(HOME), headers: [] });
    work = () => connections.update(ORG, id, { ...input(AWAY), headers: [] });
    expect(await late()).toBe("CONNECTION_CHANGED");
    expect(await sent()).toEqual([AWAY, undefined]);
  });
});
