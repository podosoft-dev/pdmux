import { expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import type { SecretRequestState, SecretRequestView } from "@pdmux/core";
import { AppException } from "../common/app-exception";
import type { HttpConnectionDto } from "../http-connections/dto/http-connection.dto";
import { HttpConnection } from "../http-connections/http-connection.entity";
import { HttpConnectionsService } from "../http-connections/http-connections.service";
import type { DataSource } from "typeorm";
import { ConnectionHeaderPlace } from "./connection-header";
import { SecretRequest } from "./secret-request.entity";
import { SecretRequestsService, type AskingKey, type RecordSecretRequest } from "./secret-requests.service";

/** The service over a real database with a clock and keys of the test's own. */

export const PERSON = { user: { id: "u-1", role: "admin" } };
export const HOME = "https://tracker.example/api";
export const AWAY = "https://elsewhere.example/api";

export interface Bench {
  db: DataSource;
  connections: HttpConnectionsService;
  /** Two of them, as two API processes. */
  replicas: [SecretRequestsService, SecretRequestsService];
  /** What the test turns: the time, whether the key works, who may manage, and what happens between the check and the writing, and between the reading of a request and of its place. */
  set: { now: number; keyWorks: boolean; mayManage: boolean; between: () => Promise<unknown>; beforeLook: () => Promise<unknown> };
  audited: { action: string; metadata: Record<string, unknown> }[];
  /** An organization of its own for each test, so that no place of one is another's. */
  org: string;
  key(keyId?: string): AskingKey;
  connection(name: string, headers?: Record<string, string>): Promise<string>;
  move(id: string, name: string, baseUrl: string): Promise<unknown>;
  /** Asks for a header, `raw`. */
  ask(name: string, header?: string, keyId?: string, replica?: number): Promise<string>;
  store(id: string, value: string, replica?: number): Promise<string>;
  state(id: string): Promise<SecretRequestState>;
  /** What the page shows, which a value is sent for from then on. */
  view(id: string): Promise<SecretRequestView>;
  sent(id: string): Promise<{ to: string; headers: Record<string, string> }>;
}

export async function codeOf(work: Promise<unknown>): Promise<string> {
  try { await work; return "ok"; } catch (error) {
    if (!(error instanceof AppException)) return String(error);
    const { state, problem } = (error.details ?? {}) as { state?: string; problem?: string };
    return [error.code, state ?? problem].filter(Boolean).join(" ");
  }
}

/** What a person's page keeps: what it was last shown of a request. A request that nobody looked at is looked at when it is stored. */
export function pageOf(view: (id: string) => Promise<SecretRequestView>) {
  const digests = new Map<string, string>();
  const look = async (id: string): Promise<SecretRequestView> => {
    const shown = await view(id);
    digests.set(id, shown.digest);
    return shown;
  };
  return {
    view: look,
    /** Opened as soon as it was asked for, which not everybody may. */
    opened: async (id: string): Promise<string> => { await look(id).catch(() => undefined); return id; },
    digest: async (id: string): Promise<string> => digests.get(id) ?? look(id).then(({ digest }) => digest, () => "nobody saw it"),
  };
}

const dto = (name: string, baseUrl: string, headers: Record<string, string> = {}): HttpConnectionDto =>
  ({ name, baseUrl, methods: ["GET"], headers: Object.entries(headers).map(([header, value]) => ({ name: header, value })) }) as HttpConnectionDto;

export function bench(db: DataSource): Bench {
  process.env.BETTER_AUTH_SECRET ??= "secret-requests-test-secret-of-at-least-32";
  const org = `org-${randomUUID().slice(0, 8)}`;
  const connections = new HttpConnectionsService(db.getRepository(HttpConnection));
  const set: Bench["set"] = { now: Date.now(), keyWorks: true, mayManage: true, between: async () => undefined, beforeLook: async () => undefined };
  const place = new ConnectionHeaderPlace(connections);
  const look = place.look.bind(place);
  place.look = async (request, within) => { if (!within) await set.beforeLook(); return look(request, within); };
  const take = place.take.bind(place);
  place.take = async (request, values) => { const write = await take(request, values); await set.between(); return write; };
  const replica = (): SecretRequestsService => new SecretRequestsService({
    db, places: [place], now: () => set.now,
    keyWorks: async () => set.keyWorks,
    permissions: { require: async () => { throw new Error("a header needs none"); }, holds: async () => false },
    assertMayManage: async () => { if (!set.mayManage) throw new AppException("FLEET_ADMIN_REQUIRED", "Fleet administrator access is required", 403); },
    organizationName: async () => "Acme",
  });
  const replicas: Bench["replicas"] = [replica(), replica()];
  const audited: Bench["audited"] = [];
  const record: RecordSecretRequest = async (action, { metadata }) => { audited.push({ action, metadata }); };
  const key = (keyId = "key-1"): AskingKey => ({ credential: "api-key", keyId: `${org}-${keyId}`, keyName: "deploy", userId: "u-1", organizationId: org });
  const page = pageOf((id) => replicas[0].view("u-1", id));
  return {
    db, connections, replicas, set, audited, org, key, view: page.view,
    connection: async (name, headers = {}) => (await connections.create(org, dto(name, HOME, headers), PERSON)).id,
    move: (id, name, baseUrl) => connections.update(org, id, dto(name, baseUrl), PERSON),
    ask: async (name, header = "Authorization", keyId, nth = 0) => page.opened((await replicas[nth % 2]!.ask(key(keyId), { kind: "http-connection-header", target: name, settings: { header, format: "raw" } })).id),
    store: async (id, value, nth = 0) => codeOf(replicas[nth % 2]!.store("u-1", id, { values: { value }, digest: await page.digest(id) }, record)),
    state: async (id) => (await replicas[0].status(key(), id)).state,
    sent: async (id) => { const { target, headers } = await connections.resolveById(org, id); return { to: `${target.origin}${target.basePath}`, headers }; },
  };
}

/** What has to hold on SQLite and on PostgreSQL alike. */
export function togetherCases(open: () => Bench): void {
  it("[TC-PDMCP-539] of ten values at once, through two processes, one is stored and the others hear so", async () => {
    const at = open();
    const connection = await at.connection("tracker");
    const id = await at.ask("tracker");
    const said = await Promise.all(Array.from({ length: 10 }, (_, nth) => at.store(id, `value-${nth}`, nth)));
    expect(said.filter((code) => code === "ok")).toHaveLength(1);
    expect(new Set(said)).toEqual(new Set(["ok", "SECRET_REQUEST_CLOSED stored"]));
    expect((await at.sent(connection)).headers).toEqual({ Authorization: `value-${said.indexOf("ok")}` });
  });

  it("[TC-PDMCP-541] a value never lands at an address that was changed at the same time", async () => {
    const at = open();
    for (let round = 0; round < 12; round += 1) {
      const name = `tracker-${round}`;
      const connection = await at.connection(name);
      const id = await at.ask(name, "Authorization", `key-${round}`);
      // Which of the two comes first is different from round to round.
      const late = async <T>(ms: number, work: () => Promise<T>): Promise<T> => { await Bun.sleep(ms); return work(); };
      const [stored, moved] = await Promise.all([late(round % 3 === 1 ? 2 : 0, () => at.store(id, "for-home")), late(round % 3 === 2 ? 2 : 0, () => codeOf(at.move(connection, name, AWAY)))]);
      const { to, headers } = await at.sent(connection);
      expect([round, stored, moved, to, headers]).toEqual(
        to === AWAY
          ? [round, stored === "ok" ? "ok" : "SECRET_REQUEST_CLOSED address-changed", "ok", AWAY, {}]
          : [round, "ok", "CONNECTION_CHANGED", HOME, { Authorization: "for-home" }],
      );
    }
  });

  it("[TC-PDMCP-541] an address that changes between the check and the writing refuses the value", async () => {
    const at = open();
    const connection = await at.connection("tracker");
    const id = await at.ask("tracker");
    at.set.between = async () => { at.set.between = async () => undefined; await at.move(connection, "tracker", AWAY); };
    expect(await at.store(id, "for-home")).toBe("SECRET_REQUEST_CLOSED address-changed");
    expect(await at.sent(connection)).toEqual({ to: AWAY, headers: {} });
    expect(await at.state(id)).toBe("address-changed");
  });

  it("[TC-PDMCP-560] a value for what the page does not show any more is not stored, whenever that changed", async () => {
    const at = open();
    const connection = await at.connection("tracker");
    const id = await at.ask("tracker");
    const byHand = (value: string): Promise<unknown> => at.connections.update(at.org, connection, dto("tracker", HOME, { Authorization: value }), PERSON);
    // A value was stored meanwhile, which the page would have said is replaced: before the press, and between the check and the writing.
    await byHand("by hand");
    expect(await at.store(id, "over it")).toBe("SECRET_REQUEST_CHANGED");
    expect([await at.state(id), (await at.view(id)).replaces]).toEqual(["waiting", true]);
    await at.connections.update(at.org, connection, dto("tracker", HOME), PERSON);
    await at.view(id);
    at.set.between = async () => { at.set.between = async () => undefined; await byHand("by hand"); };
    expect(await at.store(id, "over it")).toBe("SECRET_REQUEST_CHANGED");
    expect((await at.sent(connection)).headers).toEqual({ Authorization: "by hand" });

    // Which value is stored there says nothing: the digest is of what is shown, and nothing secret is.
    const { digest } = await at.view(id);
    await byHand("another");
    expect((await at.view(id)).digest).toBe(digest);
    expect(await at.store(id, "over it")).toBe("ok");
    expect((await at.sent(connection)).headers).toEqual({ Authorization: "over it" });
  });

  it("[TC-PDMCP-560] a value that comes while another one is stored hears that one was stored, not that something changed", async () => {
    const at = open();
    const connection = await at.connection("tracker");
    const id = await at.ask("tracker");
    let first = "";
    at.set.beforeLook = async () => { at.set.beforeLook = async () => undefined; first = await at.store(id, "first"); };
    expect([await at.store(id, "second"), first]).toEqual(["SECRET_REQUEST_CLOSED stored", "ok"]);
    expect((await at.sent(connection)).headers).toEqual({ Authorization: "first" });
  });

  it("[TC-PDMCP-548] asked for five times at once, one request waits; and a key has five of them at most", async () => {
    const at = open();
    await at.connection("tracker");
    const ids = await Promise.all(Array.from({ length: 5 }, (_, nth) => at.ask("tracker", "Authorization", undefined, nth)));
    const states = await Promise.all(ids.map((id) => at.state(id)));
    expect(states.sort()).toEqual(["replaced", "replaced", "replaced", "replaced", "waiting"]);

    // Five keys at once, and still one place.
    const others = await Promise.all(Array.from({ length: 5 }, (_, nth) => at.ask("tracker", "X-Shared", `other-${nth}`, nth)));
    expect((await Promise.all(others.map((id) => at.state(id)))).filter((state) => state === "waiting")).toHaveLength(1);

    const more = await Promise.all(Array.from({ length: 8 }, (_, nth) => codeOf(at.ask("tracker", `X-Token-${nth}`, undefined, nth))));
    expect(more.filter((code) => code === "ok")).toHaveLength(4);
    expect(new Set(more)).toEqual(new Set(["ok", "SECRET_REQUEST_LIMIT"]));
    expect(await at.db.getRepository(SecretRequest).countBy({ organizationId: at.org, keyId: at.key().keyId })).toBe(9);
  });
}
