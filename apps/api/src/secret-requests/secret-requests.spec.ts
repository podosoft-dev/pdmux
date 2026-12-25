import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { DataSource } from "typeorm";
import { createAppDataSource } from "../database/app-data-source";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { HttpConnection } from "../http-connections/http-connection.entity";
import { SecretRequest } from "./secret-request.entity";
import { AWAY, bench, codeOf, HOME, PERSON, togetherCases, type Bench } from "./secret-requests.fixture";

const MINUTE = 60_000;
const DAY = 86_400_000;

let db: DataSource;
let at: Bench;
beforeEach(async () => {
  db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: ":memory:", entities: [HttpConnection, SecretRequest], synchronize: true });
  await db.initialize();
  at = bench(db);
});
afterEach(async () => { await db.destroy(); });

describe("secret requests on SQLite", () => {
  togetherCases(() => at);

  it("[TC-PDMCP-535] takes a header of a connection and refuses what it does not know, without repeating it", async () => {
    await at.connection("tracker", { "X-Old": "kept" });
    const ask = (target: string | undefined, settings: Record<string, unknown>): Promise<unknown> => at.replicas[0].ask(at.key(), { kind: "http-connection-header", target, settings });
    expect(await ask("tracker", { header: "x-old", format: "bearer" })).toMatchObject({
      target: { type: "http-connection", name: "tracker" }, address: HOME, addressCheck: "unknown", replaces: true, settings: { header: "x-old", format: "bearer" }, expiresAt: new Date(at.set.now + 15 * MINUTE),
    });
    expect(await ask("tracker", { header: "X-New", format: "raw" })).toMatchObject({ replaces: false });
    for (const [target, settings, code] of [
      [undefined, { header: "X-New", format: "raw" }, "VALIDATION_ERROR"],
      ["tracker", { header: "X-New" }, "VALIDATION_ERROR"],
      ["tracker", { header: "X-New", format: "raw", value: "tk_sent-along" }, "VALIDATION_ERROR"],
      ["tracker", { header: "X-New", format: "tk_sent-along" }, "VALIDATION_ERROR"],
      ["tracker", { header: "Host", format: "raw" }, "CONNECTION_INVALID"],
      ["tracker", { header: "two words", format: "raw" }, "CONNECTION_INVALID"],
      ["another", { header: "X-New", format: "raw" }, "CONNECTION_NOT_FOUND"],
    ] as const) {
      const failure = await ask(target, settings).then(() => null, (error: unknown) => error);
      expect([settings, failure]).toMatchObject([settings, { code }]);
      expect(JSON.stringify([String(failure), failure])).not.toContain("tk_sent-along");
    }
    // A GitHub token is a bearer token: nothing has to be said.
    await at.connections.create(at.org, { name: "hub", baseUrl: "https://api.github.com", methods: ["GET", "POST", "PATCH", "DELETE"], headers: [], kind: "github" } as never, PERSON);
    expect(await ask("hub", { header: "Authorization" })).toMatchObject({ settings: { format: "bearer" }, addressCheck: "official" });
    await at.connections.create(at.org, { name: "own-hub", baseUrl: "https://git.example.test/api/v3", methods: ["GET", "POST", "PATCH", "DELETE"], headers: [], kind: "github" } as never, PERSON);
    expect(await codeOf(ask("own-hub", { header: "X-Other" }))).toBe("VALIDATION_ERROR");
    // Only a key that works with the admin tier.
    at.set.keyWorks = false;
    expect(await codeOf(at.ask("tracker"))).toBe("API_KEY_FORBIDDEN");
  });

  it("[TC-PDMCP-559] at GitHub's and Jira Cloud's own addresses nothing but Authorization is asked for, whatever the connection's kind", async () => {
    const connect = (name: string, baseUrl: string, kind: string): Promise<unknown> =>
      at.connections.create(at.org, { name, baseUrl, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], headers: [], kind } as never, PERSON);
    await connect("hub", "https://api.github.com", "github");
    await connect("plain", "https://api.github.com/repos", "http");
    await connect("jira", "https://acme.atlassian.net", "http");
    await connect("elsewhere", "https://git.example.test/api/v3", "github");
    const ask = (target: string, header: string): Promise<unknown> => at.replicas[0].ask(at.key(), { kind: "http-connection-header", target, settings: { header, format: "bearer" } });
    for (const [target, service] of [["hub", "GitHub"], ["plain", "GitHub"], ["jira", "Jira Cloud"]] as const) {
      for (const header of ["X-GitHub-Api-Version", "Accept", "X-Authorization"]) {
        const refused = await ask(target, header).then(() => null, (error: unknown) => error) as { code: string; statusCode: number; message: string } | null;
        expect([target, header, refused?.code, refused?.statusCode]).toEqual([target, header, "SECRET_HEADER_REFUSED", 400]);
        expect(refused?.message).toContain(`${service}, which takes a secret in the Authorization header alone`);
      }
      expect([target, await codeOf(ask(target, "authorization"))]).toEqual([target, "ok"]);
    }
    expect(await db.getRepository(SecretRequest).count()).toBe(3);
    expect(await codeOf(ask("elsewhere", "PRIVATE-TOKEN"))).toBe("ok");
  });

  it("[TC-PDMCP-536] a key hears each end of its request, and of another account's no more than of none", async () => {
    const connection = await at.connection("tracker");
    const first = await at.ask("tracker");
    expect(await at.state(first)).toBe("waiting");
    const second = await at.ask("tracker");
    expect([await at.state(first), await at.state(second)]).toEqual(["replaced", "waiting"]);
    expect(await at.store(second, "one")).toBe("ok");
    expect(await at.state(second)).toBe("stored");

    const third = await at.ask("tracker");
    at.set.keyWorks = false;
    expect(await at.state(third)).toBe("key-unusable");
    at.set.keyWorks = true;
    at.set.mayManage = false;
    expect(await at.state(third)).toBe("key-unusable");
    at.set.mayManage = true;
    await at.move(connection, "tracker", AWAY);
    expect(await at.state(third)).toBe("address-changed");
    await at.connections.remove(at.org, connection);
    expect(await at.state(third)).toBe("target-gone");

    await at.connection("other");
    const fourth = await at.ask("other");
    at.set.now += 15 * MINUTE;
    expect(await at.state(fourth)).toBe("expired");
    // Asked for again after its time it stays expired: nothing took its place while it waited.
    await at.ask("other");
    expect(await at.state(fourth)).toBe("expired");

    const [status] = at.replicas;
    for (const [who, id] of [[{ ...at.key(), userId: "u-2" }, fourth], [{ ...at.key(), organizationId: "org-b" }, fourth], [at.key(), crypto.randomUUID()], [at.key(), "x"]] as const) {
      expect(await codeOf(status.status(who, id))).toBe("SECRET_REQUEST_NOT_FOUND");
    }
    // Another key of the same person may ask how it stands.
    expect((await status.status(at.key("key-2"), fourth)).state).toBe("expired");
  });

  it("[TC-PDMCP-539] a value of the wrong shape ends nothing, and after 15 minutes none is taken", async () => {
    const connection = await at.connection("tracker");
    const id = await at.ask("tracker");
    for (const [value, problem] of [["", "empty"], ["  ", "empty"], ["a\nb", "line-break"], ["a\u200bb", "characters"], ["a".repeat(4_097), "too-long"]] as const) {
      expect(await at.store(id, value)).toBe(`SECRET_VALUE_INVALID ${problem}`);
    }
    const body = async (sent: unknown): Promise<string> => codeOf(at.replicas[0].store("u-1", id, sent, async () => undefined));
    const { digest } = await at.view(id);
    for (const sent of [
      null, "text", { digest }, { values: {}, digest }, { values: { value: 1 }, digest }, { values: { value: "a", more: "b" }, digest }, { values: { other: "a" }, digest },
      { values: { value: "a" }, digest, address: AWAY }, { values: { value: "a" } }, { values: { value: "a" }, digest: null },
    ]) {
      expect([sent, await body(sent)]).toEqual([sent, "VALIDATION_ERROR"]);
    }
    expect(await at.state(id)).toBe("waiting");
    at.set.now += 15 * MINUTE - 1;
    expect(await at.store(id, "in time")).toBe("ok");
    const late = await at.ask("tracker");
    at.set.now += 15 * MINUTE;
    expect(await at.store(late, "too late")).toBe("SECRET_REQUEST_CLOSED expired");
    // Its time runs out while the value is on its way.
    const slow = await at.ask("tracker");
    at.set.between = async () => { at.set.now += 15 * MINUTE; };
    expect(await at.store(slow, "too late")).toBe("SECRET_REQUEST_CLOSED expired");
    expect((await at.sent(connection)).headers).toEqual({ Authorization: "in time" });
  });

  it("[TC-PDMCP-539] a value that cannot be written leaves the request waiting", async () => {
    const connection = await at.connection("tracker");
    const id = await at.ask("tracker");
    await db.query(`CREATE TRIGGER broken BEFORE UPDATE ON http_connections BEGIN SELECT RAISE(ABORT, 'the words of the database'); END`);
    expect(await at.store(id, "kept out")).toBe("INTERNAL_ERROR");
    await db.query("DROP TRIGGER broken");
    // And the other way round: a request that cannot end stores nothing.
    await db.query(`CREATE TRIGGER broken BEFORE UPDATE ON secret_requests BEGIN SELECT RAISE(ABORT, 'the words of the database'); END`);
    expect(await at.store(id, "kept out")).toBe("INTERNAL_ERROR");
    await db.query("DROP TRIGGER broken");
    expect([await at.state(id), (await at.sent(connection)).headers]).toEqual(["waiting", {}]);
    expect(await at.store(id, "second try")).toBe("ok");
  });

  it("[TC-PDMCP-542] a connection made again under the same name gets nothing, and the other headers keep their values", async () => {
    const gone = await at.connection("tracker");
    const id = await at.ask("tracker");
    await at.connections.remove(at.org, gone);
    const again = await at.connection("tracker");
    expect(await at.state(id)).toBe("target-gone");
    expect(await at.store(id, "for the first")).toBe("SECRET_REQUEST_CLOSED target-gone");
    expect((await at.sent(again)).headers).toEqual({});

    const connection = await at.connection("two", { "X-Team": "ops", authorization: "old", "X-More": "more" });
    const [before] = await at.connections.list(at.org).then((all) => all.filter(({ name }) => name === "two"));
    const second = await at.ask("two");
    expect(await at.replicas[0].view("u-1", second)).toMatchObject({ replaces: true });
    expect(await at.store(second, "new")).toBe("ok");
    expect((await at.sent(connection)).headers).toEqual({ "X-Team": "ops", "X-More": "more", Authorization: "new" });
    const after = await at.connections.find(at.org, { id: connection });
    expect(after).toEqual({ ...before!, headerNames: ["X-Team", "X-More", "Authorization"], updatedAt: after!.updatedAt });
    expect(await at.replicas[0].view("u-1", second)).toMatchObject({ state: "stored", replaces: false });
  });

  it("[TC-PDMCP-548] a key asks 100 times in 7 days, and the settings stay open to the person", async () => {
    const connection = await at.connection("tracker");
    for (let nth = 0; nth < 100; nth += 1) await at.ask("tracker");
    const failure = await at.ask("tracker").then(() => null, (error: unknown) => error);
    expect(failure).toMatchObject({ code: "SECRET_REQUEST_LIMIT", statusCode: 429, details: { limit: 100, again: new Date(at.set.now + 7 * DAY).toISOString() } });
    // Another key has its own count, and a refusal ends nothing.
    expect(await codeOf(at.ask("tracker", "X-Other", "key-2"))).toBe("ok");
    expect(await db.getRepository(SecretRequest).countBy({ outcome: "replaced" })).toBe(99);
    await at.connections.update(at.org, connection, { name: "tracker", baseUrl: HOME, methods: ["GET"], headers: [{ name: "Authorization", value: "by hand" }] } as never, PERSON);
    expect((await at.sent(connection)).headers).toEqual({ Authorization: "by hand" });
    at.set.now += 7 * DAY;
    expect(await codeOf(at.ask("tracker"))).toBe("ok");
  });

  it("[TC-PDMCP-549] what ended is removed after 7 days, and a waiting request outlives a restart", async () => {
    const connection = await at.connection("tracker");
    const stored = await at.ask("tracker");
    expect(await at.store(stored, "one")).toBe("ok");
    const left = await at.ask("tracker");
    const kept = async (): Promise<string[]> => (await db.getRepository(SecretRequest).find()).map(({ id }) => id).sort();
    at.set.now += 7 * DAY - 1;
    await at.replicas[0].sweep();
    expect(await kept()).toEqual([stored, left].sort());
    at.set.now += 1;
    await at.replicas[0].sweep();
    expect(await kept()).toEqual([left]);
    at.set.now += 15 * MINUTE;
    await at.replicas[0].sweep();
    expect(await kept()).toEqual([]);

    // Another process, with nothing but the database.
    const waiting = await at.ask("tracker");
    const later = bench(db);
    later.set.now = at.set.now + MINUTE;
    expect((await later.replicas[0].status(at.key(), waiting)).state).toBe("waiting");
    expect(await later.store(waiting, "after the restart")).toBe("ok");
    expect((await at.sent(connection)).headers).toEqual({ Authorization: "after the restart" });
  });

  it("[TC-PDMCP-549] the cleaning is on the job queue", async () => {
    const jobs: Record<string, () => Promise<void>> = {};
    const every: unknown[] = [];
    at.replicas[0].start({
      process: async (name: string, run: () => Promise<void>) => { jobs[name] = run; return () => undefined; },
      schedule: async (...args: unknown[]) => { every.push([args[0], args[3]]); },
    } as never);
    expect(every).toEqual([["pdmux.secret-requests.sweep", { everyMs: 60 * MINUTE }]]);
    await at.connection("tracker");
    await at.ask("tracker");
    at.set.now += 8 * DAY;
    await jobs["pdmux.secret-requests.sweep"]!();
    expect(await db.getRepository(SecretRequest).count()).toBe(0);
  });
});
