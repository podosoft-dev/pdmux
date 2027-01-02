import { afterEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import "reflect-metadata";

import { renderError } from "../app";
import { AppException } from "../common/app-exception";
import { ConversationRequest } from "../conversations/conversation-request.entity";
import { APP_DOCUMENTED_ROUTES } from "../core/api-contract.extensions";
import { ServiceRegistry, type AppContext } from "../core/services";
import { HOST_A, HOST_X, ORG, tmux } from "../claims/testing/claims-harness";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { NOTES_DOCUMENTED_HTTP_ROUTES, NOTES_HTTP_ROUTES } from "./notes.contract";
import { notesHttpPlugin } from "./notes.http";
import { notesHarness, type NotesHarness } from "./testing/notes-harness";

type Session = { user: { id: string; name: string; email: string; role: string }; session: { activeOrganizationId: string | null } };
const member: Session = { user: { id: "u-member", name: "Pat", email: "pat@example.test", role: "user" }, session: { activeOrganizationId: ORG } };

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

interface Audited {
  action: string;
  type?: string;
  id?: string;
  metadata?: Record<string, unknown>;
}

/**
 * The plugin over the real notes service. ⚠ ONLY what the routes may use is there: anything
 * else the pdmux services hold (the dispatch, the terminal relay, the agents) throws when read,
 * so a route that typed a note into a terminal or touched a lease fails here.
 */
async function app() {
  const h = await notesHarness();
  open.push(h);
  await h.report(HOST_A, [tmux("$3", "w3")]);
  const audited: Audited[] = [];
  const allowed: Record<string, unknown> = {
    auth: { requireSession: async () => member },
    database: { assertReady: () => undefined },
    audit: { recordRequest: async (action: string, _request: Request, _session: unknown, target: Omit<Audited, "action">) => { audited.push({ action, ...target }); } },
    notes: h.notes,
  };
  const touched: string[] = [];
  const services = new ServiceRegistry();
  services.register(PDMUX, new Proxy(allowed, {
    get(target, key) {
      if (typeof key === "string" && !(key in target)) {
        touched.push(key);
        throw new Error(`the notes routes read pdmux.${key}`);
      }
      return target[key as string];
    },
  }) as unknown as PdmuxServices);
  const plugin = new Elysia()
    // The app's own envelope for a refusal, so the shape the web answers with is the real one.
    .onError(({ code, error, path, set }) => (error instanceof AppException ? renderError(code, error, path, set) : undefined))
    .use(notesHttpPlugin({ services } as AppContext));
  const handle = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown>; contentType: string }> => {
    const response = await plugin.handle(new Request(`http://pdmux.test${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    const raw = await response.text();
    if (process.env.NOTES_DEBUG) console.log(method, path, response.status, raw.slice(0, 300));
    return { status: response.status, json: JSON.parse(raw) as Record<string, unknown>, contentType: response.headers.get("content-type") ?? "" };
  };
  return { h, audited, handle, touched };
}

const code = (json: Record<string, unknown>): string | undefined => (json.error as { code?: string } | undefined)?.code;
const W3 = { hostId: HOST_A, backend: "tmux", tmuxId: "$3" };

describe("[TC-PDCOORD-074] the note routes are the ones the contract lists", () => {
  it("[TC-PDCOORD-074] serves exactly the routes its contract lists, documented for the API reference", () => {
    const services = new ServiceRegistry();
    services.register(PDMUX, {} as PdmuxServices);
    const routes = ((notesHttpPlugin({ services } as AppContext) as Elysia).routes as { method: string; path: string }[])
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    expect(routes).toEqual([...NOTES_HTTP_ROUTES].sort());
    for (const route of NOTES_DOCUMENTED_HTTP_ROUTES) expect(APP_DOCUMENTED_ROUTES).toContain(route);
  });
});

describe("[TC-PDCOORD-075] a person reads a session's notes, leaves one, marks them read and turns them off", () => {
  it("[TC-PDCOORD-075] sends as the person, lists for the session, counts per session, and audits no text", async () => {
    const { audited, handle } = await app();
    const secret = "the vault path is kv/team/deploy";
    const sent = await handle("POST", "/notes", { ...W3, text: secret });
    expect(sent.status).toBe(200);
    expect(sent.json.note).toMatchObject({ from: { kind: "person", name: "Pat" }, kind: "text", text: secret, read: false });
    const read = await handle("POST", "/notes/read", W3);
    expect(read.json).toMatchObject({ unread: 1, more: 0, accepting: true });
    expect(await handle("GET", "/notes")).toMatchObject({ status: 200, json: { sessions: [{ hostId: HOST_A, backend: "tmux", sessionKey: "$3", unread: 1, muted: false }] } });
    const id = (sent.json.note as { id: string }).id;
    expect((await handle("POST", "/notes/ack", { ...W3, ids: [id] })).json).toEqual({ marked: 1 });
    // Mark all read: every unread note, by name of none.
    await handle("POST", "/notes", { ...W3, text: "second" });
    await handle("POST", "/notes", { ...W3, text: "third" });
    expect((await handle("POST", "/notes/ack", { ...W3, all: true })).json).toEqual({ marked: 2 });
    expect((await handle("PUT", "/notes/accepting", { ...W3, accepting: false })).json).toEqual({ accepting: false });
    expect((await handle("POST", "/notes", { ...W3, text: "while off" })).status).toBe(409);
    expect(audited.map((entry) => entry.action)).toEqual(["note.send", "note.send", "note.send", "note.mute"]);
    expect(audited[0]).toEqual({ action: "note.send", type: "session", id: `${HOST_A}/tmux/$3`, metadata: { hostId: HOST_A, kind: "text", length: secret.length } });
    expect(JSON.stringify(audited)).not.toContain("vault");
  });

  it("[TC-PDCOORD-078] lists a person the session's newest notes, and counts the older ones", async () => {
    const { h, handle } = await app();
    for (let index = 0; index < 22; index++) {
      h.clock.now += 1000;
      await h.notes.send(ORG, { hostId: HOST_A, backend: "tmux", sessionKey: "$3" }, { kind: "session", key: `session:s${index}`, name: `s${index}` }, `n${index}`);
    }
    const read = await handle("POST", "/notes/read", W3);
    expect((read.json.notes as { text: string }[]).map((note) => note.text)).toEqual(Array.from({ length: 20 }, (_, index) => `n${index + 2}`));
    expect(read.json).toMatchObject({ unread: 22, more: 2 });
  });

  it("[TC-PDCOORD-075] answers a sender's eleventh note in ten minutes with 429 in the error envelope", async () => {
    // The panel's refusal in the browser test (TC-PDWEB-255) is answered with this shape.
    const { handle } = await app();
    for (let n = 0; n < 10; n += 1) expect((await handle("POST", "/notes", { ...W3, text: `limit ${n}` })).status).toBe(200);
    const refused = await handle("POST", "/notes", { ...W3, text: "one more" });
    expect(refused.status).toBe(429);
    expect(refused.contentType).toContain("application/json");
    expect(refused.json).toMatchObject({
      success: false,
      error: { code: "NOTE_RATE_LIMITED", message: "One sender may leave at most 10 notes for a session in 10 minutes.", statusCode: 429, path: "/notes" },
    });
  });

  it("[TC-PDCOORD-423] a note sent again with its number is left once, whatever a second one would be refused for, and a refusal uses no number up", async () => {
    const { h, audited, handle } = await app();
    const numbered = { ...W3, text: "once", requestId: "0B9CEB1C-4C6A-4D0B-9C0E-0123456789AB" };
    const texts = async () => (await h.noteRows()).map((row) => row.text);
    await handle("PUT", "/notes/accepting", { ...W3, accepting: false });
    expect(code((await handle("POST", "/notes", numbered)).json)).toBe("NOTE_TARGET_OFF");
    await handle("PUT", "/notes/accepting", { ...W3, accepting: true });
    expect((await handle("POST", "/notes", numbered)).status).toBe(200);
    const again = await handle("POST", "/notes", { ...numbered, requestId: numbered.requestId.toLowerCase() });
    expect([again.status, code(again.json)]).toEqual([409, "NOTE_DUPLICATE"]);
    // The same words with another number are another note, a second later too.
    expect((await handle("POST", "/notes", { ...numbered, requestId: "0b9ceb1c-4c6a-4d0b-9c0e-0123456789ac" })).status).toBe(200);
    expect(await texts()).toEqual(["once", "once"]);
    // Newer notes took its place, and by now the limit, the switch and the end of the session refuse: it was left all the same.
    for (let n = 0; n < 8; n += 1) {
      h.clock.now += 1000;
      await handle("POST", "/notes", { ...W3, text: `more ${n}` });
    }
    expect(code((await handle("POST", "/notes", { ...W3, text: "past the limit" })).json)).toBe("NOTE_RATE_LIMITED");
    expect(code((await handle("POST", "/notes", numbered)).json)).toBe("NOTE_DUPLICATE");
    await handle("PUT", "/notes/accepting", { ...W3, accepting: false });
    expect(code((await handle("POST", "/notes", numbered)).json)).toBe("NOTE_DUPLICATE");
    await h.report(HOST_A, []);
    expect(code((await handle("POST", "/notes", numbered)).json)).toBe("NOTE_DUPLICATE");
    expect(await texts()).not.toContain("once");
    expect(audited.filter((entry) => entry.action === "note.send")).toHaveLength(10);
    expect(code((await handle("POST", "/notes", { ...W3, text: "x", requestId: "no uuid" })).json)).toBe("VALIDATION_ERROR");
  });

  it("[TC-PDCOORD-423] a second try while the first is still being saved waits for it, and leaves no second note", async () => {
    const { h, handle } = await app();
    const numbered = { ...W3, text: "once", requestId: "0b9ceb1c-4c6a-4d0b-9c0e-0123456789ab" };
    const tries = await Promise.all(Array.from({ length: 5 }, () => handle("POST", "/notes", numbered)));
    expect(tries.map((one) => one.status).sort()).toEqual([200, 409, 409, 409, 409]);
    expect(await h.noteRows()).toHaveLength(1);
    // A day later the number is forgotten, and so is the row that kept it.
    h.clock.now += 86_400_001;
    await h.report(HOST_A, [tmux("$3", "w3")]);
    expect((await handle("POST", "/notes", { ...numbered, requestId: "0b9ceb1c-4c6a-4d0b-9c0e-0123456789ac" })).status).toBe(200);
    expect(await h.db.getRepository(ConversationRequest).count()).toBe(1);
  });

  it("[TC-PDCOORD-423] a note that could not be stored uses no number up, so the next try leaves it", async () => {
    const { h, handle } = await app();
    const numbered = { ...W3, text: "once", requestId: "0b9ceb1c-4c6a-4d0b-9c0e-0123456789ab" };
    await h.db.query("CREATE TRIGGER no_room BEFORE INSERT ON session_notes BEGIN SELECT RAISE(FAIL, 'no room'); END");
    const from = { kind: "person" as const, key: "person:u-member", name: "Pat" };
    await expect(h.notes.sendOnce(ORG, { hostId: HOST_A, backend: "tmux", sessionKey: "$3" }, from, numbered.text, numbered.requestId)).rejects.toThrow("no room");
    expect(await h.db.getRepository(ConversationRequest).count()).toBe(0);
    await h.db.query("DROP TRIGGER no_room");
    expect((await handle("POST", "/notes", numbered)).status).toBe(200);
    expect(await h.noteRows()).toHaveLength(1);
  });

  it("[TC-PDCOORD-075] refuses another organization's host, a missing session id and an unknown field", async () => {
    const { h, handle } = await app();
    await h.report(HOST_X, [tmux("$3")]);
    expect(code((await handle("POST", "/notes", { hostId: HOST_X, backend: "tmux", tmuxId: "$3", text: "x" })).json)).toBe("HOST_NOT_FOUND");
    expect(code((await handle("POST", "/notes/read", { hostId: HOST_X, backend: "tmux", tmuxId: "$3" })).json)).toBe("HOST_NOT_FOUND");
    expect(code((await handle("PUT", "/notes/accepting", { hostId: HOST_X, backend: "tmux", tmuxId: "$3", accepting: false })).json)).toBe("HOST_NOT_FOUND");
    expect(code((await handle("POST", "/notes", { hostId: HOST_A, backend: "tmux", text: "x" })).json)).toBe("VALIDATION_ERROR");
    expect(code((await handle("POST", "/notes", { ...W3, text: "x", ttlSec: 60 })).json)).toBe("VALIDATION_ERROR");
    expect(code((await handle("POST", "/notes/ack", { ...W3, ids: [] })).json)).toBe("VALIDATION_ERROR");
    expect(code((await handle("POST", "/notes/ack", W3)).json)).toBe("VALIDATION_ERROR");
    expect(code((await handle("POST", "/notes/ack", { ...W3, all: false, ids: ["00000000-0000-4000-8000-000000000001"] })).json)).toBe("VALIDATION_ERROR");
    expect(code((await handle("POST", "/notes/ack", { ...W3, all: true, ids: ["00000000-0000-4000-8000-000000000001"] })).json)).toBe("VALIDATION_ERROR");
    expect(await h.noteRows()).toEqual([]);
    expect(await h.muteRows()).toEqual([]);
  });
});

describe("[TC-PDCOORD-071] a person's note is not terminal input", () => {
  it("[TC-PDCOORD-071] reaches no terminal, lease or agent: the routes use the notes, the audit and the session alone", async () => {
    const { handle, touched } = await app();
    expect((await handle("POST", "/notes", { ...W3, text: "stop after this run" })).status).toBe(200);
    expect((await handle("POST", "/notes/read", W3)).status).toBe(200);
    expect((await handle("PUT", "/notes/accepting", { ...W3, accepting: true })).status).toBe(200);
    expect(touched).toEqual([]);
  });
});
