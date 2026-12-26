import { afterEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import "reflect-metadata";

import { renderError } from "../app";
import { HOST_A, NATIVE_1, ORG } from "../claims/testing/claims-harness";
import { AppException } from "../common/app-exception";
import { ServiceRegistry, type AppContext } from "../core/services";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { SHARES } from "../shares/shares.http";
import { chatPlugin } from "./chat.http";
import { ResourceShare } from "../fleet/resource-share.entity";
import { Host } from "../hosts/host.entity";
import { ChatSeen } from "./chat-seen.entity";
import { agentSession, chatRig, nativeAgent, person, type Rig } from "./testing/chat-harness";

/** The routes: who is let in, what comes back, and what is left behind by who is not. */

const open: Rig[] = [];
afterEach(async () => {
  for (const rig of open.splice(0)) await rig.close();
});

describe("[TC-PDCOORD-305] what the routes hand the reads", () => {
  const SHARED = "88888888-8888-4888-8888-888888888888";

  for (const by of ["hosts", "sessions"] as const) {
    it(`[TC-PDCOORD-305] passes the ${by} shared to the person`, async () => {
      const { r, ask } = await app({ [by]: [SHARED] });
      r.sharing.on = true;
      await r.h.db.getRepository(Host).insert({ id: SHARED, organizationId: "personal:owner", label: "owners-box" });
      await r.h.db.getRepository(ResourceShare).insert({
        resourceType: "host", hostId: SHARED, sessionKey: null, homeScope: "personal:owner", teamId: "t1", grantedBy: "owner", ownerTeamMemberId: "m1", level: "operate",
      });
      await r.h.report(SHARED, [agentSession("$1", 10, "theirs")]);
      const chat = await r.chat({ host: SHARED, org: "personal:owner", key: "$1", created: 10, name: "theirs" });
      await r.message(chat, "assistant", "shared words");
      expect((await ask(`/chat/session?chat=${chat}`)).status).toBe(200);
      expect(JSON.stringify((await ask("/chat/sessions")).json)).toContain("shared words");
    });
  }

  it("[TC-PDCOORD-290] keeps notes as long as the organization says", async () => {
    const { r, ask } = await app();
    await r.note({ text: "older than the retention", at: r.h.clock.now - 31 * 24 * 60 * 60 * 1000 });
    expect((await ask("/chat/sessions")).json).toMatchObject({ sessions: [] });
  });

  it("[TC-PDAUTO-898] a native session named in upper case is the session its host reports", async () => {
    const { r, ask } = await app();
    await r.h.report(HOST_A, [nativeAgent(NATIVE_1, 700, "builder")]);
    await r.message(await r.chat({ host: HOST_A, backend: "native", key: NATIVE_1, created: 700, name: "builder" }), "assistant", "built it");
    const answer = await ask(`/chat/session?hostId=${HOST_A}&backend=native&sessionKey=${NATIVE_1.toUpperCase()}`);
    expect(answer.status).toBe(200);
    expect(JSON.stringify(answer.json)).toContain("built it");
  });

  it("[TC-PDCOORD-286] refuses text no database can store", async () => {
    const { ask } = await app();
    expect((await ask("/chat/sessions?q=%00")).status).toBe(400);
    expect((await ask("/chat/seen", "PUT", { ...key, sessionKey: "a\u0000", at: AT })).status).toBe(400);
  });
});

type Tier = "read" | "write" | "admin";

async function app(shares: { hosts?: string[]; sessions?: string[] } = {}) {
  const r = await chatRig();
  open.push(r);
  await r.h.report(HOST_A, [agentSession("$3", 100, "billing")]);
  let caller: unknown = person();
  const services = new ServiceRegistry();
  services.register(PDMUX, {
    auth: { requireSession: async () => caller },
    database: { assertReady: () => undefined },
    dataSource: r.h.db,
    conversations: r.chats,
    fleetSettings: { resolve: async () => ({ sessionNoteRetentionDays: 30 }) },
    hostEvents: { publishChatSeen: (userId: string) => r.seen.push(userId) },
  } as unknown as PdmuxServices);
  services.register(SHARES, { sharedHosts: async () => (shares.hosts ?? []).map((hostId) => ({ hostId })), sharedSessions: async () => (shares.sessions ?? []).map((hostId) => ({ hostId })) } as never);
  const plugin = new Elysia()
    .onError(({ code, error, path, set }) => (error instanceof AppException ? renderError(code, error, path, set) : undefined))
    .use(chatPlugin({ services } as AppContext));
  const ask = async (path: string, method = "GET", body?: unknown, as: unknown = person()): Promise<{ status: number; json: Record<string, unknown> & { error?: { code?: string } } }> => {
    caller = as;
    const response = await plugin.handle(new Request(`http://pdmux.test${path}`, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }));
    return { status: response.status, json: (await response.json()) as never };
  };
  return { r, ask };
}

const key = { hostId: HOST_A, backend: "tmux", sessionKey: "$3" };
const AT = "2026-12-14T00:00:00.000Z";
const ROUTES: [string, string, unknown?][] = [
  ["GET", "/chat/unseen"], ["GET", "/chat/sessions"], ["GET", "/chat/session?hostId=11111111-1111-4111-8111-111111111111&backend=tmux&sessionKey=%243"], ["PUT", "/chat/seen", { ...key, at: AT }], ["PUT", "/chat/seen-all", { at: AT }],
];
const withKey = (tier?: Tier) => ({ ...person(), apiKey: tier ? { keyId: "k1", tier } : { keyId: "k1" } });

describe("[TC-PDCOORD-286] an API key reads and moves nothing", () => {
  it("[TC-PDCOORD-286] refuses every tier on all five routes, and writes nothing", async () => {
    const { r, ask } = await app();
    for (const tier of ["read", "write", "admin", undefined] as const) {
      for (const [method, path, body] of ROUTES) {
        const answer = await ask(path, method, body, withKey(tier));
        expect([tier, method, path, answer.status, answer.json.error?.code]).toEqual([tier, method, path, 403, "FORBIDDEN"]);
      }
    }
    expect(await r.h.db.getRepository(ChatSeen).count()).toBe(0);
    expect(await r.h.db.query(`SELECT * FROM "chat_seen_since"`)).toHaveLength(0);
  });

  it("[TC-PDCOORD-286] answers a person, and refuses to move for a session an administrator opened", async () => {
    const { r, ask } = await app();
    await r.note({ at: Date.parse(AT) - 1000 });
    for (const [method, path, body] of ROUTES) {
      expect([method, path, (await ask(path, method, body)).status]).toEqual([method, path, 200]);
    }
    const as = person("pat", ORG, { impersonatedBy: "boss" });
    for (const [method, path, body] of ROUTES) {
      const answer = await ask(path, method, body, as);
      expect([method, path, answer.status]).toEqual([method, path, method === "GET" ? 200 : 403]);
    }
    // One move: seen-all at the time counting began moves nothing.
    expect(r.seen).toEqual(["pat"]);
  });

  it("[TC-PDCOORD-314] takes one time for all of a session, or the notes' and the answers' own", async () => {
    const { r, ask } = await app();
    await r.message(await r.chat({ created: 100 }), "assistant", "an answer");
    await r.note({ createdSession: 100 });
    const marks = async () => (await r.h.db.getRepository(ChatSeen).find()).map(({ notesAt, answersAt }) => [notesAt?.toISOString() ?? null, answersAt?.toISOString() ?? null]);
    const [one, two, three] = ["2026-12-14T00:00:01.000Z", "2026-12-14T00:00:02.000Z", "2026-12-14T00:00:03.000Z"];
    r.h.clock.now = Date.parse(three);
    for (const times of [{}, { at: one, notesAt: one }, { at: one, answersAt: one }, { at: one, notesAt: one, answersAt: one }, { notesAt: "yesterday" }, { answersAt: null }, { at: null, notesAt: one }]) {
      const answer = await ask("/chat/seen", "PUT", { ...key, ...times });
      expect([times, answer.status, answer.json.error?.code]).toEqual([times, 400, "VALIDATION_ERROR"]);
    }
    expect(await marks()).toEqual([]);
    expect((await ask("/chat/seen", "PUT", { ...key, notesAt: two })).status).toBe(200);
    expect(await marks()).toEqual([[two, null]]);
    expect((await ask("/chat/seen", "PUT", { ...key, answersAt: one })).json).toMatchObject({ seenAt: one });
    expect(await marks()).toEqual([[two, one]]);
    expect((await ask("/chat/seen", "PUT", { ...key, notesAt: three, answersAt: two })).json).toMatchObject({ seenAt: two });
    expect(await marks()).toEqual([[three, two]]);
    expect((await ask("/chat/seen", "PUT", { ...key, at: three })).json).toMatchObject({ seenAt: three });
    expect(await marks()).toEqual([[three, three]]);
  });

  it("[TC-PDCOORD-305] takes one way of naming a session, and only one", async () => {
    const { r, ask } = await app();
    const chat = await r.chat({ created: 100 });
    const named = "hostId=11111111-1111-4111-8111-111111111111&backend=tmux&sessionKey=%243";
    expect((await ask(`/chat/session?chat=${chat}`)).status).toBe(200);
    expect((await ask(`/chat/session?${named}`)).status).toBe(200);
    for (const query of ["", "?backend=tmux", `?chat=${chat}&${named}`, `?chat=${chat}&endedAt=${AT}`, `?chat=${chat}&backend=tmux`, "?chat=nothing"]) {
      expect([query, (await ask(`/chat/session${query}`)).status]).toEqual([query, 400]);
    }
  });

  it("[TC-PDCOORD-286] refuses a body or a query it does not know, and a session nobody reaches", async () => {
    const { ask } = await app();
    expect((await ask("/chat/seen", "PUT", { ...key, at: "yesterday" })).status).toBe(400);
    expect((await ask("/chat/seen", "PUT", { ...key, at: AT, userId: "sam" })).status).toBe(400);
    expect((await ask("/chat/sessions?show=everything")).status).toBe(400);
    const missing = await ask("/chat/seen", "PUT", { ...key, hostId: "33333333-3333-4333-8333-333333333333", at: AT });
    expect([missing.status, missing.json.error?.code]).toEqual([404, "CHAT_SESSION_NOT_FOUND"]);
  });
});

describe("[TC-PDCOORD-318] whose note the last one is", () => {
  it("[TC-PDCOORD-318] the list and one session's row mark the note of the person who reads, and of nobody else", async () => {
    const { r, ask } = await app();
    await r.note({ from: { person: "pat" }, text: "please rebase first" });
    const one = `/chat/session?hostId=${HOST_A}&backend=tmux&sessionKey=%243`;
    type Answer = { last: { text: string; from: Record<string, unknown> } | null };
    const ends = async (as: unknown): Promise<unknown[]> => {
      const list = (await ask("/chat/sessions", "GET", undefined, as)).json.sessions as Answer[];
      const row = (await ask(one, "GET", undefined, as)).json.session as Answer;
      return [list[0]?.last?.from.mine, row.last?.from.mine];
    };
    expect(await ends(person())).toEqual([true, true]);
    expect(await ends(person("somebody"))).toEqual([undefined, undefined]);
  });
});
