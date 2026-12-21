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
import { notesHarness, ref, type NotesHarness } from "./testing/notes-harness";

/** The two reads of exchanged notes as the web asks for them: who is let in, what comes back, and what is left behind. */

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
      ["createdAt", "deliverable", "direction", "from", "id", "kind", "readAt", "readBy", "text", "to"],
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
