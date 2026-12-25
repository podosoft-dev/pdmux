import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { DataSource, EntitySubscriberInterface } from "typeorm";
import { AppException } from "../common/app-exception";
import { createAppDataSource } from "../database/app-data-source";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import type { HttpConnectionDto } from "./dto/http-connection.dto";
import { HttpConnection } from "./http-connection.entity";
import { HttpConnectionsService, type ConnectionCaller } from "./http-connections.service";

/**
 * A saved header value goes only to the address it was entered for. Over a real database, because
 * which columns a save writes, and when, is part of it.
 */

const ORG = "org-a";
/** A server administrator signed in as a person. */
const PERSON = { user: { id: "u-1", role: "admin" } };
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
  id = (await connections.create(ORG, input(HOME, "for-home"), PERSON)).id;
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
      const error = await refusal(connections.update(ORG, id, { ...input(address), internal: true }, PERSON));
      expect([address, error.code, error.details]).toEqual([address, "CONNECTION_INVALID", { problems: [{ field: "headers", code: "CONNECTION_HEADER_VALUE_REQUIRED" }] }]);
    }
    expect(await row()).toEqual(before);
  });

  it("[TC-PDMCP-199] the same address keeps the value however it is written, and a new value or no header moves it", async () => {
    for (const address of [`${HOME}/`, "https://TRACKER.example/api", "HTTPS://tracker.example:443/api//"]) {
      await connections.update(ORG, id, input(address), PERSON);
      expect(await sent()).toEqual([HOME, "for-home"]);
    }
    await connections.update(ORG, id, input(AWAY, "for-away"), PERSON);
    expect(await sent()).toEqual([AWAY, "for-away"]);
    await connections.update(ORG, id, { ...input(HOME), headers: [] }, PERSON);
    expect(await sent()).toEqual([HOME, undefined]);
  });

  it("[TC-PDMCP-204] a new value saved while the address moves never lands at the new address", async () => {
    await connections.update(ORG, id, input(AWAY, "for-away"), PERSON);
    const moved = (await row()).headerSecret;
    await connections.update(ORG, id, input(HOME, "for-home"), PERSON);
    // Between what the save of a new value read and what it writes, somebody moves the connection with a value of their own.
    let moves = 1;
    const between: EntitySubscriberInterface<HttpConnection> = {
      listenTo: () => HttpConnection,
      beforeUpdate: async ({ manager }) => {
        if (moves-- > 0) await manager.query(`UPDATE "http_connections" SET "baseUrl" = ?, "headerSecret" = ? WHERE "id" = ?`, [AWAY, moved, id]);
      },
    };
    db.subscribers.push(between);

    const error = await refusal(connections.update(ORG, id, input(HOME, "new-for-home"), PERSON));
    expect([error.statusCode, error.code]).toEqual([409, "CONNECTION_CHANGED"]);
    expect(moves).toBe(0);
    expect(await sent()).toEqual([AWAY, "for-away"]);
    // Asked again, it is one change after the other.
    await connections.update(ORG, id, input(HOME, "new-for-home"), PERSON);
    expect(await sent()).toEqual([HOME, "new-for-home"]);
  });

  it("[TC-PDMCP-204] a save is refused when only the address changed meanwhile, or only a value", async () => {
    let work: (() => Promise<unknown>) | null = null;
    const between: EntitySubscriberInterface<HttpConnection> = {
      listenTo: () => HttpConnection,
      beforeUpdate: async () => { const now = work; work = null; await now?.(); },
    };
    db.subscribers.push(between);
    const late = async (): Promise<string> => (await refusal(connections.update(ORG, id, { ...input(HOME), headers: (await row()).headerNames.map((name) => ({ name })), internal: true }, PERSON))).code;

    work = () => connections.update(ORG, id, input(HOME, "newer"), PERSON);
    expect(await late()).toBe("CONNECTION_CHANGED");
    expect(await sent()).toEqual([HOME, "newer"]);
    // Without headers there is no stored value to tell the two apart.
    await connections.update(ORG, id, { ...input(HOME), headers: [] }, PERSON);
    work = () => connections.update(ORG, id, { ...input(AWAY), headers: [] }, PERSON);
    expect(await late()).toBe("CONNECTION_CHANGED");
    expect(await sent()).toEqual([AWAY, undefined]);
  });
});

describe("who says what an internal connection reaches", () => {
  const INNER = "http://10.0.0.5:8080/api";
  /** Each of these manages the connections of its own scope. */
  const OTHERS: Record<string, ConnectionCaller> = {
    "an MCP tool": null,
    "an administrator's key": { ...PERSON, apiKey: { keyId: "k-1", tier: "admin" } },
    "a key as the sign-in library shows it": { ...PERSON, session: { apiKey: { id: "k-1", name: "ops" } } as never },
    "somebody who administers nothing": { user: { id: "u-2", role: "user" } },
    "nobody": {},
  };
  const inner = (baseUrl = INNER, value?: string): HttpConnectionDto => ({ ...input(baseUrl, value), internal: true });
  const refused = async (promise: Promise<unknown>): Promise<unknown[]> => { const { statusCode, code } = await refusal(promise); return [statusCode, code]; };
  const ADMIN_ONLY = [403, "CONNECTION_INTERNAL_ADMIN_ONLY"];

  it("[TC-PDMCP-530] only a server administrator who signed in makes one, turns one internal, or moves one", async () => {
    const { id: internal } = await connections.create(ORG, { ...inner(INNER, "for-inner"), name: "inner" }, PERSON);
    const before = await db.getRepository(HttpConnection).find();
    for (const [who, caller] of Object.entries(OTHERS)) {
      const asked: Record<string, () => Promise<unknown>> = {
        make: () => connections.create(ORG, { ...inner(INNER, "x"), name: "new" }, caller),
        "turn on": () => connections.update(ORG, id, { ...input(HOME), internal: true }, caller),
        "turn on and move": () => connections.update(ORG, id, inner(INNER, "x"), caller),
        move: () => connections.update(ORG, internal, { ...inner("http://10.0.0.6:8080/api", "x"), name: "inner" }, caller),
        "move by a path": () => connections.update(ORG, internal, { ...inner(`${INNER}/admin`, "x"), name: "inner" }, caller),
      };
      for (const [what, ask] of Object.entries(asked)) expect([who, what, await refused(ask())]).toEqual([who, what, ADMIN_ONLY]);
    }
    expect(await db.getRepository(HttpConnection).find()).toEqual(before);

    await connections.update(ORG, id, inner(INNER, "x"), PERSON);
    await connections.update(ORG, internal, { ...inner("http://10.0.0.6:8080/api", "x"), name: "inner" }, { user: { role: ["user", "admin"] } });
    expect((await connections.list(ORG)).map(({ baseUrl, internal: on }) => [baseUrl, on])).toEqual([["http://10.0.0.6:8080/api", true], [INNER, true]]);
  });

  const JIRA = { kind: "jira", deployment: "datacenter", methods: ["GET", "POST", "PUT"] } as const;
  const SITE = "https://jira.lan";
  const jira = (siteUrl?: string | null): HttpConnectionDto => ({ ...inner(), ...JIRA, siteUrl }) as unknown as HttpConnectionDto;

  it("[TC-PDMCP-530] the site address of an internal one is theirs too, also as it becomes a Jira connection", async () => {
    await connections.update(ORG, id, inner(INNER, "for-inner"), PERSON);
    const plain = await row();
    for (const [who, caller] of Object.entries(OTHERS)) expect([who, await refused(connections.update(ORG, id, jira(SITE), caller))]).toEqual([who, ADMIN_ONLY]);
    expect(await row()).toEqual(plain);

    await connections.update(ORG, id, jira(SITE), PERSON);
    const before = await row();
    expect(before.siteUrl).toBe(SITE);
    for (const [who, caller] of Object.entries(OTHERS)) {
      for (const other of ["https://10.0.0.9", "https://jira.lan:8443", `${SITE}/other`]) {
        expect([who, other, await refused(connections.update(ORG, id, jira(other), caller))]).toEqual([who, other, ADMIN_ONLY]);
        // Without a kind the stored one stays, and the site address is looked at all the same.
        expect([who, other, await refused(connections.update(ORG, id, { ...jira(other), kind: undefined }, caller))]).toEqual([who, other, ADMIN_ONLY]);
      }
    }
    expect(await row()).toEqual(before);
    await connections.update(ORG, id, jira("https://10.0.0.9"), PERSON);
    expect((await row()).siteUrl).toBe("https://10.0.0.9");
  });

  it("[TC-PDMCP-530] in the desktop app the one person owns the server", async () => {
    const desktop = { PDMUX_DESKTOP_RUNTIME: "1", DATABASE_PROVIDER: "sqlite", HOST: "127.0.0.1" };
    const kept = Object.fromEntries(Object.keys(desktop).map((name) => [name, process.env[name]]));
    Object.assign(process.env, desktop);
    try {
      for (const caller of [null, { user: { id: "local", role: "user" } }]) await connections.update(ORG, id, inner(caller ? INNER : `${INNER}/v2`, "x"), caller);
    } finally {
      for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    expect(await row()).toMatchObject({ baseUrl: INNER, internal: true });
  });

  it("[TC-PDMCP-531] one that exists keeps working, and anybody who edits connections edits the rest of it or switches it off", async () => {
    for (const [who, caller] of Object.entries(OTHERS)) {
      await connections.update(ORG, id, inner(INNER, "for-inner"), PERSON);
      await connections.update(ORG, id, inner(`${INNER}/`), caller);
      await connections.update(ORG, id, { ...inner(), methods: ["GET", "POST"] }, caller);
      expect([who, await sent(), (await row()).internal]).toEqual([who, [INNER, "for-inner"], true]);
      await connections.update(ORG, id, inner(INNER, "changed"), caller);
      expect([who, await sent()]).toEqual([who, [INNER, "changed"]]);
      // Off, at another address in the same step; and not on again.
      await connections.update(ORG, id, input(HOME, "for-home"), caller);
      expect([who, await sent(), (await row()).internal]).toEqual([who, [HOME, "for-home"], false]);
      expect([who, await refused(connections.update(ORG, id, { ...input(HOME), internal: true }, caller))]).toEqual([who, ADMIN_ONLY]);
    }
  });

  it("[TC-PDMCP-531] the same site address, however it is written, stays through anybody's edit, and anybody takes it away", async () => {
    for (const [who, caller] of Object.entries(OTHERS)) {
      await connections.update(ORG, id, { ...jira(SITE), ...inner(INNER, "for-inner"), methods: [...JIRA.methods] }, PERSON);
      for (const same of [SITE, `${SITE}/`, "https://JIRA.lan:443"]) await connections.update(ORG, id, jira(same), caller);
      await connections.update(ORG, id, { ...inner(), methods: [...JIRA.methods] }, caller);
      expect([who, (await row()).siteUrl]).toEqual([who, SITE]);
      await connections.update(ORG, id, jira(null), caller);
      expect([who, (await row()).siteUrl, (await row()).internal]).toEqual([who, null, true]);
      // One that is not internal has whichever site address: nothing private is reached by it.
      await connections.update(ORG, id, { ...jira("https://site.example"), internal: false, baseUrl: HOME, headers: [] }, caller);
      expect([who, (await row()).siteUrl]).toEqual([who, "https://site.example"]);
    }
  });

  it("[TC-PDMCP-531] turning one internal does not take in a site address that was saved meanwhile", async () => {
    // Without a header, or its value would be sealed anew and tell the two apart.
    const open = (siteUrl: string | null): HttpConnectionDto => ({ ...jira(siteUrl), internal: false, baseUrl: HOME, headers: [] });
    for (const start of [null, SITE]) {
      await connections.update(ORG, id, open(start), PERSON);
      let work: (() => Promise<unknown>) | null = () => connections.update(ORG, id, open("https://10.0.0.9"), null);
      const between: EntitySubscriberInterface<HttpConnection> = {
        listenTo: () => HttpConnection,
        beforeUpdate: async () => { const now = work; work = null; await now?.(); },
      };
      db.subscribers.push(between);
      expect(await refused(connections.update(ORG, id, { ...open(start), internal: true }, PERSON))).toEqual([409, "CONNECTION_CHANGED"]);
      expect(await row()).toMatchObject({ internal: false, siteUrl: "https://10.0.0.9" });
    }
  });

  it("[TC-PDMCP-531] an edit that began while it was internal does not turn it on again after somebody switched it off", async () => {
    await connections.update(ORG, id, inner(HOME, "for-home"), PERSON);
    let work: (() => Promise<unknown>) | null = () => db.query(`UPDATE "http_connections" SET "internal" = 0 WHERE "id" = ?`, [id]);
    const between: EntitySubscriberInterface<HttpConnection> = {
      listenTo: () => HttpConnection,
      beforeUpdate: async () => { const now = work; work = null; await now?.(); },
    };
    db.subscribers.push(between);
    expect(await refused(connections.update(ORG, id, inner(HOME), null))).toEqual([409, "CONNECTION_CHANGED"]);
    expect((await row()).internal).toBe(false);
  });
});
