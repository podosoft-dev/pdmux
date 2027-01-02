import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Elysia } from "elysia";
import "reflect-metadata";

import { AgentLocalService } from "../agents/agent-local.service";
import { renderError } from "../app";
import { HOST_A, HOST_B, HOST_X, ORG, OTHER_ORG, tmux } from "../claims/testing/claims-harness";
import { AppException } from "../common/app-exception";
import { ServiceRegistry, type AppContext } from "../core/services";
import { Host } from "../hosts/host.entity";
import { ProductLogger } from "../logging/product-logger";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { registerNoteOperations } from "./notes-local";
import { notesHttpPlugin } from "./notes.http";
import { EXCHANGE_PAGE } from "./note-exchange";
import { SessionNote } from "./session-note.entity";
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

/** The reads of exchanged notes as the web asks for them: who is let in, what comes back, and what is left behind. */

const open: NotesHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

type Tier = "read" | "write" | "admin";
const who = (activeOrganizationId: string | null, tier?: Tier) => ({
  user: { id: "u-member", name: "Pat", email: "pat@example.test", role: "user" },
  session: { activeOrganizationId },
  ...(tier ? { apiKey: { keyId: "k1", tier } } : {}),
});

const SECRET = "the vault path is kv/team/deploy";
const A3 = ref(HOST_A, "tmux", "$3");
const B5 = ref(HOST_B, "tmux", "$5");
const QUERY = `hostId=${HOST_A}&backend=tmux&tmuxId=%243`;

async function app() {
  const h = await notesHarness(30);
  open.push(h);
  await h.report(HOST_A, [tmux("$3", "billing")]);
  await h.report(HOST_B, [tmux("$5", "deploy")]);
  await h.notes.send(ORG, A3, await h.notes.sessionSender(ORG, B5), SECRET);
  let caller = who(ORG);
  const audited: string[] = [];
  const services = new ServiceRegistry();
  // Only what the routes may use: anything else the pdmux services hold is undefined, and using it fails.
  services.register(PDMUX, {
    auth: { requireSession: async () => caller },
    database: { assertReady: () => undefined },
    audit: { recordRequest: async (action: string) => { audited.push(action); } },
    notes: h.notes,
  } as unknown as PdmuxServices);
  const plugin = new Elysia()
    .onError(({ code, error, path, set }) => (error instanceof AppException ? renderError(code, error, path, set) : undefined))
    .use(notesHttpPlugin({ services } as AppContext));
  const ask = async (path: string, as = who(ORG), method = "GET", body?: unknown): Promise<{ status: number; json: Record<string, unknown>; raw: string }> => {
    caller = as;
    const response = await plugin.handle(new Request(`http://pdmux.test${path}`, {
      method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    }));
    const raw = await response.text();
    return { status: response.status, json: JSON.parse(raw) as Record<string, unknown>, raw };
  };
  return { h, audited, ask };
}

const refusal = (answer: { status: number; json: Record<string, unknown> }): unknown[] => {
  const error = answer.json.error as { code?: string; details?: { reason?: string } } | undefined;
  return [answer.status, error?.code];
};

describe("[TC-PDCOORD-129] a read-tier key reads no exchanged note, and a note's text is left nowhere", () => {
  it("[TC-PDCOORD-129] refuses a read key on both reads, and answers a person and a key that may act, as POST /notes/read does", async () => {
    const { ask } = await app();
    for (const path of [`/notes/session?${QUERY}`, "/notes/exchanges", "/notes/exchanges?q=vault"]) {
      const refused = await ask(path, who(ORG, "read"));
      expect([path, ...refusal(refused)]).toEqual([path, 403, "API_KEY_FORBIDDEN"]);
      expect(refused.raw).not.toContain("vault");
      for (const as of [who(ORG), who(ORG, "write"), who(ORG, "admin")]) {
        const answer = await ask(path, as);
        expect([path, answer.status, answer.raw.includes(SECRET)]).toEqual([path, 200, true]);
      }
    }
  });

  it("[TC-PDCOORD-129] writes no audit row, notice, log line or error with the text, or with what was searched for", async () => {
    const { h, audited, ask } = await app();
    const written: unknown[] = [];
    const keep = (...args: unknown[]): void => { written.push(args); };
    const spies = [
      ...(["log", "warn", "error", "debug"] as const).map((level) => spyOn(ProductLogger.prototype, level).mockImplementation(keep)),
      ...(["log", "info", "warn", "error", "debug"] as const).map((level) => spyOn(console, level).mockImplementation(keep)),
    ];
    const answers: string[] = [];
    try {
      const published = h.notesPublished.length;
      await ask(`/notes/session?${QUERY}`);
      await ask("/notes/exchanges?q=vault");
      for (const path of [`/notes/exchanges?q=${"vault ".repeat(40)}`, "/notes/exchanges?q=vault%00", "/notes/exchanges?q=vault&cursor=vault", `/notes/session?${QUERY}&endedAt=vault`, `/notes/session?${QUERY}&text=vault`, "/notes/session?hostId=vault"]) {
        const answer = await ask(path);
        expect([path, answer.status]).toEqual([path, 400]);
        answers.push(answer.raw);
      }
      // Keeping a note, marking its sessions ended and letting go of it say nothing about it either.
      await h.notes.noteHeartbeat(HOST_A, [tmux("$9")]);
      await h.notes.noteHeartbeat(HOST_B, [tmux("$9")]);
      h.clock.now += 31 * 24 * 60 * 60 * 1000;
      await h.notes.sweep();
      expect(await h.noteRows()).toEqual([]);
      expect(h.notesPublished.slice(published).every((scope) => scope === ORG)).toBe(true);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(JSON.stringify(answers)).not.toContain("vault");
    expect(JSON.stringify([written, h.notices, audited])).not.toContain("vault");
    expect(audited).toEqual([]);
  });
});

describe("[TC-PDCOORD-128] the reads are the caller's one organization's", () => {
  it("[TC-PDCOORD-128] another organization, and a person outside any, get none of it and 404 for the session", async () => {
    const { ask } = await app();
    for (const as of [who(OTHER_ORG), who(null)]) {
      const list = await ask("/notes/exchanges", as);
      expect([list.status, list.json.exchanges]).toEqual([200, []]);
      const one = await ask(`/notes/session?${QUERY}`, as);
      expect(refusal(one)).toEqual([404, "HOST_NOT_FOUND"]);
      expect(one.raw).not.toContain(SECRET);
    }
  });

  it("[TC-PDCOORD-128] an end on a host of another organization comes over the wire as nothing but hidden", async () => {
    const { h, ask } = await app();
    await h.db.getRepository(Host).update({ id: HOST_B }, { organizationId: OTHER_ORG });
    const { json, raw } = await ask(`/notes/session?${QUERY}`);
    expect((json.notes as { from: unknown }[])[0]?.from).toEqual({ kind: "session", hidden: true });
    for (const secret of [HOST_B, "build-02"]) expect(raw).not.toContain(secret);
    expect((await ask("/notes/exchanges?q=build-02")).json.exchanges).toEqual([]);
  });
});

describe("[TC-PDCOORD-131] the answers say where to go on and how long notes are kept", () => {
  it("[TC-PDCOORD-131] gives the notes, the cursor and the retention, empty when there are none, and refuses what it cannot read", async () => {
    const { ask } = await app();
    const one = await ask(`/notes/session?${QUERY}`);
    expect(one.json).toMatchObject({ next: null, retentionDays: 30 });
    expect((one.json.notes as Record<string, unknown>[]).map((note) => Object.keys(note).sort())).toEqual([
      ["createdAt", "deliverable", "direction", "from", "id", "kind", "readAt", "readBy", "rev", "text", "to"],
    ]);
    expect((await ask("/notes/exchanges?q=nothing%20like%20it")).json).toEqual({ exchanges: [], next: null, retentionDays: 30 });
    expect(refusal(await ask("/notes/exchanges?cursor=abc"))).toEqual([400, "INVALID_CURSOR"]);
    expect(refusal(await ask(`/notes/session?hostId=${HOST_A}&backend=tmux`))).toEqual([400, "VALIDATION_ERROR"]);
    expect(refusal(await ask(`/notes/session?hostId=${HOST_X}&backend=tmux&tmuxId=%243`))).toEqual([404, "HOST_NOT_FOUND"]);
  });

  it("[TC-PDCOORD-133] reads an ended session by the endedAt an end gave", async () => {
    const { h, ask } = await app();
    h.clock.now += 1234;
    await h.notes.noteHeartbeat(HOST_A, [tmux("$9")]);
    expect((await ask(`/notes/session?${QUERY}`)).json.notes).toEqual([]);
    const [entry] = (await ask("/notes/exchanges")).json.exchanges as { last: { to: { ended: boolean; endedAt: string } } }[];
    expect(entry?.last.to.ended).toBe(true);
    const ended = await ask(`/notes/session?${QUERY}&endedAt=${encodeURIComponent(entry?.last.to.endedAt ?? "")}`);
    expect((ended.json.notes as { text: string }[]).map((note) => note.text)).toEqual([SECRET]);
  });
});

describe("[TC-PDCOORD-147] the reads take a host and a time as they may be written, and refuse a time that is none", () => {
  const LETTERED = "abcdefab-cdef-4abc-8def-abcdefabcdef";

  it("[TC-PDCOORD-147] a host's id in capitals is that host: the same notes, each its way, and a note left for it is one of them", async () => {
    const { h, ask } = await app();
    await h.db.getRepository(Host).insert({ id: LETTERED, organizationId: ORG, label: "build-03" });
    await h.report(LETTERED, [tmux("$7", "lettered")]);
    const L7 = ref(LETTERED, "tmux", "$7");
    h.clock.now += 1000;
    await h.notes.send(ORG, L7, await h.notes.sessionSender(ORG, A3), "to it");
    h.clock.now += 1000;
    await h.notes.send(ORG, A3, await h.notes.sessionSender(ORG, L7), "from it");
    h.clock.now += 1000;
    const session = { hostId: LETTERED.toUpperCase(), backend: "tmux", tmuxId: "$7" };
    expect((await ask("/notes", who(ORG), "POST", { ...session, text: "from Pat" })).status).toBe(200);
    for (const id of [LETTERED, LETTERED.toUpperCase()]) {
      const { json } = await ask(`/notes/session?hostId=${id}&backend=tmux&tmuxId=%247`);
      expect([id, (json.notes as { direction: string; text: string }[]).map((note) => [note.direction, note.text])]).toEqual([id, [["received", "from Pat"], ["sent", "from it"], ["received", "to it"]]]);
    }
    expect((await ask("/notes/ack", who(ORG), "POST", { ...session, all: true })).json).toEqual({ marked: 2 });
  });

  it("[TC-PDCOORD-147] a form of ISO 8601 that is no moment here is a 400, and every other is read", async () => {
    const { ask } = await app();
    for (const name of ["endedAt", "at"]) {
      for (const time of ["2026-12-18T10Z", "2026-W50-5", "2026-12-18T10:10:10+09", "2026-352", "yesterday"]) {
        expect([name, time, ...refusal(await ask(`/notes/session?${QUERY}&${name}=${encodeURIComponent(time)}`))]).toEqual([name, time, 400, "VALIDATION_ERROR"]);
      }
      for (const time of ["2026-12-18T10:10:10.123Z", "2026-12-18T10:10:10+09:00", "2026-12-18"]) {
        expect([name, time, (await ask(`/notes/session?${QUERY}&${name}=${encodeURIComponent(time)}`)).status]).toEqual([name, time, 200]);
      }
    }
  });
});

describe("[TC-PDCOORD-144] the read of one session goes on with it after it ended", () => {
  it("[TC-PDCOORD-144] by the time its first answer gave, and says when it ended", async () => {
    const { h, ask } = await app();
    const opened = (await ask(`/notes/session?${QUERY}`)).json;
    expect([opened.endedAt, opened.asOf]).toEqual([null, new Date(h.clock.now).toISOString()]);
    h.clock.now += 1234;
    await h.notes.noteHeartbeat(HOST_A, [tmux("$9")]);
    const after = (await ask(`/notes/session?${QUERY}&at=${encodeURIComponent(String(opened.asOf))}`)).json;
    expect([after.endedAt, (after.notes as { text: string }[]).map((note) => note.text)]).toEqual([new Date(h.clock.now).toISOString(), [SECRET]]);
  });
});

describe("[TC-PDCOORD-142] both reads take the screen's language", () => {
  it("[TC-PDCOORD-142] by its tag, as the app's own pages have it; without one, or with one pdmux has no words for, the note is as stored", async () => {
    const { h, ask } = await app();
    h.clock.now += 1000;
    await h.notes.leaveOverlap(ORG, A3, "deploy overlaps you", "shape", "session:x", "deploy, in Korean");
    const texts = async (language: string): Promise<unknown[]> => {
      const one = (await ask(`/notes/session?${QUERY}${language}`)).json.notes as { text: string }[];
      const all = (await ask(`/notes/exchanges?q=overlaps${language}`)).json.exchanges as { last: { text: string } }[];
      return [one[0]?.text, all[0]?.last.text];
    };
    for (const tag of ["&locale=ko", "&locale=ko-KR"]) expect([tag, await texts(tag)]).toEqual([tag, ["deploy, in Korean", "deploy, in Korean"]]);
    for (const tag of ["", "&locale=en", "&locale=fr", "&locale="]) expect([tag, await texts(tag)]).toEqual([tag, ["deploy overlaps you", "deploy overlaps you"]]);
    expect((await ask(`/notes/exchanges?q=${encodeURIComponent("in Korean")}&locale=ko`)).json.exchanges).toHaveLength(1);
    expect((await ask(`/notes/exchanges?q=${encodeURIComponent("in Korean")}`)).json.exchanges).toEqual([]);
    expect(refusal(await ask(`/notes/exchanges?locale=${"k".repeat(36)}`))).toEqual([400, "VALIDATION_ERROR"]);
    // What the session and the panel's old read get names no language and has no second text.
    expect((await ask(`/notes/read`, who(ORG), "POST", { hostId: HOST_A, backend: "tmux", tmuxId: "$3" })).raw).not.toContain("in Korean");
  });
});

describe("[TC-PDCOORD-127] each way to mark a note read says who did", () => {
  it("[TC-PDCOORD-127] the session through its agent is the session; the dashboard's two marks and an MCP token are a person", async () => {
    const { h, ask } = await app();
    const local = new AgentLocalService({ getById: (id) => h.db.getRepository(Host).findOne({ where: { id } }) }, () => true, undefined, () => h.clock.now);
    registerNoteOperations(local, h.notes, h.service, async () => undefined, () => true, async () => false);
    const tools = new ApiFleetGateway(
      { keyId: "tok-1", userId: "user-1", organizationId: ORG, tier: "operate", effectiveTier: "operate", keyName: "laptop", canApprove: false, credential: "mcp-token" },
      { audit: () => undefined, notes: { service: h.notes, nameOf: async () => "Pat" } } as never,
    );
    const readBy = async (mark: (id: string) => Promise<unknown>): Promise<unknown> => {
      h.clock.now += 1000;
      const { id } = await h.notes.send(ORG, A3, await h.notes.sessionSender(ORG, B5), "mark me");
      await mark(id);
      const [note] = (await ask(`/notes/session?${QUERY}`)).json.notes as { id: string; readAt: string | null; readBy: string | null }[];
      expect([note?.id, note?.readAt]).toEqual([id, new Date(h.clock.now).toISOString()]);
      return note?.readBy;
    };
    const W3 = { hostId: HOST_A, backend: "tmux" as const, tmuxId: "$3" };
    expect(await readBy((id) => local.handle(HOST_A, { requestId: "00000000-0000-4000-8000-000000000001", op: "noteAck", session: { backend: "tmux", tmuxId: "$3" }, noteAck: { ids: [id] } }))).toBe("session");
    expect(await readBy((id) => ask("/notes/ack", who(ORG), "POST", { ...W3, ids: [id] }))).toBe("person");
    expect(await readBy(() => ask("/notes/ack", who(ORG), "POST", { ...W3, all: true }))).toBe("person");
    expect(await readBy((id) => tools.notesAck(W3, [id]))).toBe("person");
  });
});

describe("Session note history", () => {
  it("[TC-PDCOORD-216] reads individual notes in stable order across tied timestamps, independently of pairs", async () => {
    const { h, ask } = await app();
    await h.db.getRepository(SessionNote).insert(Array.from({ length: 53 }, (_, index) => ({
      organizationId: ORG, ...A3, senderKind: "person" as const, senderKey: "person:pat", senderName: "Pat",
      kind: "text" as const, text: `n${index}`, createdAt: new Date(h.clock.now + 1), expiresAt: new Date(h.clock.now + 60_000),
    })));
    const first = await ask("/notes/history");
    expect(first.status).toBe(200);
    expect(first.json.notes).toHaveLength(50);
    expect(first.json.fromSessions).toMatchObject([{ name: "deploy" }]);
    const next = await ask(`/notes/history?cursor=${first.json.next}`);
    expect(next.json).toMatchObject({ next: null, retentionDays: 30, fromSessions: [], toSessions: [] });
    const seen = [...first.json.notes as { id: string }[], ...next.json.notes as { id: string }[]];
    const expected = await h.db.getRepository(SessionNote).find({ order: { createdAt: "DESC", id: "DESC" } });
    expect(seen.map((row) => row.id)).toEqual(expected.map((row) => row.id));
    expect((await ask("/notes/exchanges")).json.exchanges).toHaveLength(2);
    expect(refusal(await ask("/notes/history?cursor=bad"))).toEqual([400, "INVALID_CURSOR"]);
  });

  it("[TC-PDCOORD-217] combines both ends, localized literal search and read state without restricting the choices", async () => {
    const { h, ask } = await app();
    const [old] = await h.noteRows();
    await h.notes.ack(ORG, A3, [old!.id]);
    await h.db.getRepository(SessionNote).update(old!.id, { textKo: "translated 10%_" });
    await h.notes.send(ORG, B5, await h.notes.sessionSender(ORG, A3), "translated 1000");
    const result = (await ask("/notes/history?read=read")).json;
    expect(result.notes).toHaveLength(1);
    const { from, to } = (result.notes as { from: { key: string }; to: { key: string } }[])[0]!;
    const pick = `fromHost=${HOST_B}&toHost=${HOST_A}&fromSession=${from.key}&toSession=${to.key}&read=read&q=10%25_&locale=ko`;
    const found = (await ask(`/notes/history?${pick}`)).json;
    expect(found.notes).toMatchObject([{ text: "translated 10%_" }]);
    expect(found.fromSessions).toHaveLength(2);
    expect(found.toSessions).toHaveLength(2);
    for (const wrong of [pick.replace(HOST_A, HOST_B), pick.replace(HOST_B, HOST_A), pick.replace(from.key, to.key), pick.replace(to.key, from.key), pick.replace("read=read", "read=unread"), pick.replace("ko", "en")]) {
      expect((await ask(`/notes/history?${wrong}`)).json.notes).toEqual([]);
    }
    for (const bad of ["read=all", "fromHost=bad", "toHost=bad", "fromSession=bad", "toSession=bad", "q=%00"]) {
      expect((await ask(`/notes/history?${bad}`)).status).toBe(400);
    }
  });

  it("[TC-PDCOORD-217] keeps ended sessions separate from later sessions with the same tmux ids", async () => {
    const { h, ask } = await app();
    h.clock.now += 1234;
    for (const host of [HOST_A, HOST_B]) await h.notes.noteHeartbeat(host, [tmux("$9")]);
    h.clock.now += 1000;
    await h.notes.send(ORG, A3, await h.notes.sessionSender(ORG, B5), "a later session");
    const all = (await ask("/notes/history")).json;
    for (const side of ["from", "to"]) {
      const choices = all[side + "Sessions"] as { ended: boolean; key: string }[];
      expect(choices.map(({ ended }) => ended)).toEqual([false, true]);
      for (const { ended, key } of choices) {
        const filtered = await ask(`/notes/history?${side}Session=${key}`);
        expect(filtered.json.notes).toMatchObject([{ text: ended ? SECRET : "a later session" }]);
      }
    }
  });

  it("[TC-PDCOORD-218] does not reveal another scope's hosts by filtering or return expired text, and marks nothing", async () => {
    const { h, ask, audited } = await app();
    const url = "/notes/history";
    expect(refusal(await ask(url, who(ORG, "read")))).toEqual([403, "API_KEY_FORBIDDEN"]);
    for (const as of [who(null), who(OTHER_ORG)]) {
      expect((await ask(url, as)).json).toMatchObject({ notes: [], fromSessions: [], toSessions: [] });
    }
    const all = (await ask(url, who(ORG, "write"))).json;
    const sender = (all.fromSessions as { key: string }[])[0]!;
    const receiver = (all.toSessions as { key: string }[])[0]!;
    expect((await ask(url + "?read=unread")).json.notes).toHaveLength(1);
    expect((await h.noteRows())[0]?.readAt).toBeNull();
    expect(audited).toEqual([]);
    await h.db.getRepository(Host).update(HOST_B, { organizationId: OTHER_ORG });
    const hidden = await ask(url);
    expect(hidden.json).toMatchObject({ fromSessions: [], notes: [{ from: { kind: "session", hidden: true } }] });
    for (const secret of [sender.key, HOST_B, "deploy (build-02)", "build-02"]) expect(hidden.raw).not.toContain(secret);
    for (const query of [`fromHost=${HOST_B}`, `fromSession=${sender.key}`, "q=build-02"]) expect((await ask(url + "?" + query)).json.notes).toEqual([]);
    await h.db.getRepository(Host).update(HOST_B, { organizationId: ORG });
    await h.db.getRepository(Host).update(HOST_A, { organizationId: OTHER_ORG });
    expect((await ask(url)).json.toSessions).toEqual([]);
    for (const query of [`toHost=${HOST_A}`, `toSession=${receiver.key}`, "q=billing"]) expect((await ask(url + "?" + query)).json.notes).toEqual([]);
    h.clock.now += 24 * 60 * 60 * 1000;
    expect((await ask(url)).json.notes).toHaveLength(1);
    expect((await ask(url + "?read=unread")).json.notes).toEqual([]);
    h.clock.now += 29 * 24 * 60 * 60 * 1000;
    expect((await ask(url)).json).toMatchObject({ notes: [], fromSessions: [], toSessions: [] });
  });
});

describe("[TC-PDCOORD-318] whose note it is", () => {
  it("[TC-PDCOORD-318] every read marks the notes of the person signed in, and nobody else's, a namesake's or a session's", async () => {
    const { ask } = await app();
    const other = { ...who(ORG), user: { ...who(ORG).user, id: "u-other" } };
    const target = { hostId: HOST_A, backend: "tmux", tmuxId: "$3" };
    expect((await ask("/notes", who(ORG), "POST", { ...target, text: "from me" })).status).toBe(200);
    expect((await ask("/notes", other, "POST", { ...target, text: "from my namesake" })).status).toBe(200);
    type Sent = { text: string; from: { key: string; mine?: boolean } };
    const reads: [string, (json: Record<string, unknown>) => Sent[]][] = [
      [`/notes/session?${QUERY}`, (json) => json.notes as Sent[]],
      ["/notes/history", (json) => json.notes as Sent[]],
      ["/notes/exchanges", (json) => (json.exchanges as { last: Sent }[]).map(({ last }) => last)],
    ];
    const marked = async (path: string, notes: (json: Record<string, unknown>) => Sent[], as: ReturnType<typeof who>): Promise<string[][]> =>
      notes((await ask(path, as)).json).map(({ text, from }) => [text, "mine" in from ? String(from.mine) : "-"]).sort();
    for (const [path, notes] of reads) {
      expect([path, await marked(path, notes, who(ORG))]).toEqual([path, [["from me", "true"], ["from my namesake", "-"], [SECRET, "-"]]]);
      expect([path, await marked(path, notes, other)]).toEqual([path, [["from me", "-"], ["from my namesake", "true"], [SECRET, "-"]]]);
      // A key acts for its person and sits at no screen.
      expect([path, await marked(path, notes, who(ORG, "write"))]).toEqual([path, [["from me", "-"], ["from my namesake", "-"], [SECRET, "-"]]]);
      // The key of an end still names nobody.
      expect((await ask(path)).raw).not.toContain("u-member");
    }
  });
});

describe("[TC-PDCOORD-426] a reader may ask what changed under a page", () => {
  it("[TC-PDCOORD-426] answers with `revs` for a time, and refuses what is no time", async () => {
    const { ask } = await app();
    const answer = await ask(`/notes/session?${QUERY}&limit=1&since=2020-01-01T00:00:00.000Z`);
    expect([answer.status, typeof (answer.json as { revs?: string }).revs]).toEqual([200, "string"]);
    expect("revs" in (await ask(`/notes/session?${QUERY}`)).json).toBe(false);
    for (const since of ["", "yesterday", "1"]) expect([since, ...refusal(await ask(`/notes/session?${QUERY}&since=${since}`))]).toEqual([since, 400, "VALIDATION_ERROR"]);
  });
});

describe("[TC-PDCOORD-418] a reader may ask for a smaller page of a session's notes", () => {
  async function many() {
    const it_ = await app();
    const sender = await it_.h.notes.sessionSender(ORG, B5);
    await it_.h.db.getRepository(SessionNote).insert(Array.from({ length: EXCHANGE_PAGE + 9 }, (_, index) => ({
      organizationId: ORG, ...A3, senderKind: "session" as const, senderKey: sender.key, senderName: sender.name, senderSessionName: "deploy",
      kind: "text" as const, text: `n${index}`, createdAt: new Date(it_.h.clock.now - Math.floor(index / 3) * 1000), readAt: null, expiresAt: new Date(it_.h.clock.now + 60_000),
    })));
    const read = async (query = ""): Promise<{ notes: { id: string }[]; next: string | null }> => {
      const answer = await it_.ask(`/notes/session?${QUERY}${query}`);
      expect([query, answer.status]).toEqual([query, 200]);
      return answer.json as never;
    };
    return { ...it_, read };
  }

  it("[TC-PDCOORD-418] gives as many as asked, and goes on from there without a gap or a double, whatever the next size", async () => {
    const { read } = await many();
    const whole = await read();
    expect(whole.notes).toHaveLength(EXCHANGE_PAGE);
    const ids: string[] = [];
    let cursor: string | null = null;
    for (const limit of [20, 1, 7, 20, EXCHANGE_PAGE]) {
      const page = await read(`&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`);
      if (page.next) expect(page.notes).toHaveLength(limit);
      ids.push(...page.notes.map((note) => note.id));
      cursor = page.next;
    }
    // The one `app` leaves is there too.
    expect([cursor, ids.length, new Set(ids).size]).toEqual([null, EXCHANGE_PAGE + 10, EXCHANGE_PAGE + 10]);
    expect(ids.slice(0, EXCHANGE_PAGE)).toEqual(whole.notes.map((note) => note.id));
  });

  it("[TC-PDCOORD-418] refuses a size past the limit, and what is no size", async () => {
    const { ask } = await app();
    for (const limit of [String(EXCHANGE_PAGE + 1), "1000000", "0", "-1", "1.5", "all", ""]) {
      expect([limit, ...refusal(await ask(`/notes/session?${QUERY}&limit=${limit}`))]).toEqual([limit, 400, "VALIDATION_ERROR"]);
    }
  });
});
