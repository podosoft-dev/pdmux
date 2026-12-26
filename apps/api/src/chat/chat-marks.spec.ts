import { afterEach, describe, expect, it } from "bun:test";
import "reflect-metadata";
import { randomUUID } from "node:crypto";

import { HOST_A, HOST_B, HOST_X, NATIVE_1, NATIVE_2, ORG, OTHER_ORG, native } from "../claims/testing/claims-harness";
import { Conversation, ConversationMessage } from "../conversations/conversation.entity";
import { sweepJob } from "../conversations/retention";
import { ResourceShare } from "../fleet/resource-share.entity";
import { Host } from "../hosts/host.entity";
import { SessionNote } from "../notes/session-note.entity";
import { chatReach } from "./chat-reach";
import { sweepChatSeen } from "./chat-retention";
import { ChatSeen } from "./chat-seen.entity";
import { chatLineText, UNSEEN_ENDED } from "./chat.service";
import { agentSession, chatRig, nativeAgent, person, type Rig, statements } from "./testing/chat-harness";

const DAY = 24 * 60 * 60 * 1000;
const PERSONAL = "99999999-9999-4999-8999-999999999999";
const OWNED = "88888888-8888-4888-8888-888888888888";
const pat = person();
const A3 = { hostId: HOST_A, backend: "tmux" as const, sessionKey: "$3" };

const open: Rig[] = [];
afterEach(async () => {
  for (const rig of open.splice(0)) await rig.close();
});

async function rig(): Promise<Rig> {
  const r = await chatRig();
  open.push(r);
  await r.h.report(HOST_A, [agentSession("$3", 100, "billing")]);
  await r.h.report(HOST_B, [agentSession("$5", 200, "deploy")]);
  await r.service.unseen(pat);
  r.h.clock.now += 1000;
  return r;
}

const rows = async (r: Rig, who = pat, hosts: string[] = []) =>
  (await r.service.unseen(who, hosts)).sessions.map((row) => [row.name, row.ended, row.notes, row.answers]);

/** A person with no organization active: their personal scope is the one they act in. */
const alone = (): ReturnType<typeof person> => {
  const who = person("pat");
  (who.session as Record<string, unknown>).activeOrganizationId = null;
  return who;
};

const shareRow = (hostId: string, level: "view" | "operate", sessionKey: string | null = null) => ({
  resourceType: sessionKey === null ? "host" as const : "session" as const, hostId, sessionKey, homeScope: "personal:owner", teamId: "t1",
  grantedBy: "owner", ownerTeamMemberId: "m1", level,
});

describe("[TC-PDCOORD-314] notes and answers are seen each for themselves", () => {
  it("[TC-PDCOORD-314] a time of one moves nothing of the other, only forward, and not past the server's clock", async () => {
    const r = await rig();
    const began = r.h.clock.now - 1000;
    const chat = await r.chat({ created: 100, name: "billing" });
    await r.message(chat, "assistant", "not on the screen yet");
    const answered = r.h.clock.now;
    r.h.clock.now += 1000;
    await r.note({ name: "billing", createdSession: 100 });
    const noted = r.h.clock.now;
    expect(await rows(r)).toEqual([["billing", false, 1, 1]]);

    // The whole of it is seen only to where counting began: no answer was.
    expect((await r.service.see(pat, [], A3, { notesAt: new Date(noted) })).seenAt).toBe(new Date(began).toISOString());
    expect(await rows(r)).toEqual([["billing", false, 0, 1]]);
    expect(r.seen).toEqual(["pat"]);

    expect((await r.service.see(pat, [], A3, { answersAt: new Date(answered) })).seenAt).toBe(new Date(answered).toISOString());
    expect(await rows(r)).toEqual([]);
    await r.service.see(pat, [], A3, { notesAt: new Date(noted - 500), answersAt: new Date(answered - 500) });
    await r.service.see(pat, [], A3, { answersAt: new Date(noted + DAY) });
    expect((await r.h.db.getRepository(ChatSeen).find()).map((mark) => [mark.notesAt!.getTime(), mark.answersAt!.getTime()])).toEqual([[noted, noted]]);
    // One for each move, none for the times that were behind.
    expect(r.seen).toEqual(["pat", "pat", "pat"]);
  });
});

describe("[TC-PDCOORD-287] a mark belongs to one session, not to an id", () => {
  async function reused(): Promise<Rig> {
    const r = await rig();
    const old = await r.chat({ created: 100, name: "billing" });
    await r.message(old, "assistant", "never seen 1");
    await r.note({ name: "billing", createdSession: 100, text: "never seen 2" });
    r.h.clock.now += 1000;
    await r.h.db.getRepository(SessionNote).update({ sessionKey: "$3" }, { sessionEndedAt: new Date(r.h.clock.now) });
    await r.h.report(HOST_A, [agentSession("$3", 500, "reports")]);
    r.h.clock.now += 1000;
    await r.note({ name: "reports", createdSession: 500, text: "to the new one" });
    return r;
  }

  it("[TC-PDCOORD-287] looking at the running session leaves the ended one of its id unseen", async () => {
    const r = await reused();
    await r.service.see(pat, [], A3, new Date(r.h.clock.now));
    expect(await rows(r)).toEqual([["billing", true, 1, 1]]);
  });

  it("[TC-PDCOORD-287] looking at the ended one leaves the running one unseen", async () => {
    const r = await reused();
    const ended = (await r.service.sessions(pat)).sessions.find((row) => row.ended)!;
    await r.service.see(pat, [], { ...A3, endedAt: new Date(ended.endedAt!) }, new Date(r.h.clock.now));
    expect(await rows(r)).toEqual([["reports", false, 1, 0]]);
  });

  it("[TC-PDCOORD-287] answers with the time of the session that was named, not of another one of its id", async () => {
    const r = await reused();
    const { endedAt } = (await r.service.sessions(pat)).sessions.find((row) => row.ended)!;
    const ended = { ...A3, endedAt: new Date(endedAt!) };
    const at = r.h.clock.now;
    r.h.clock.now += 9000;
    await r.service.see(pat, [], ended, new Date(at));
    await r.service.see(pat, [], A3, new Date(at + 9000));
    expect((await r.service.see(pat, [], ended, new Date(at - 1))).seenAt).toBe(new Date(at).toISOString());
    expect((await r.service.see(pat, [], A3, new Date(at))).seenAt).toBe(new Date(at + 9000).toISOString());
  });

  it("[TC-PDCOORD-287] names a session by one of its chats, and a mark still holds when the session ends later", async () => {
    const r = await rig();
    const chat = await r.chat({ created: 100 });
    await r.message(chat, "assistant", "seen while it ran");
    await r.service.see(pat, [], { chat }, new Date(r.h.clock.now));
    await r.h.report(HOST_A, [agentSession("$3", 500, "reports")]);
    expect(await rows(r)).toEqual([]);
  });

  it("[TC-PDCOORD-287] leaves an earlier session's notes out of the running row until they are closed", async () => {
    const r = await rig();
    await r.note({ name: "billing", createdSession: 100, text: "of the old session" });
    await r.h.report(HOST_A, [agentSession("$3", 500, "reports")]);
    expect(await rows(r)).toEqual([]);
    await r.h.notes.noteHeartbeat(HOST_A, [agentSession("$3", 500, "reports")]);
    expect(await rows(r)).toEqual([["billing", true, 1, 0]]);
  });
});

describe("[TC-PDCOORD-308] nothing is written for a session without a message", () => {
  it("[TC-PDCOORD-308] writes no row and tells nothing for made-up or empty sessions, and 404 where nothing is readable", async () => {
    const r = await rig();
    for (let index = 0; index < 20; index += 1) await r.service.see(pat, [], { ...A3, sessionKey: `made-up-${index}` }, new Date(r.h.clock.now));
    const chat = await r.chat({ created: 100 });
    await r.service.see(pat, [], A3, new Date(r.h.clock.now));
    await r.service.see(pat, [], { chat }, new Date(r.h.clock.now));
    expect([await r.h.db.getRepository(ChatSeen).count(), r.seen]).toEqual([0, []]);
    for (const name of [{ hostId: HOST_X, backend: "tmux" as const, sessionKey: "$7" }, { chat: randomUUID() }]) {
      await expect(r.service.see(pat, [], name, new Date())).rejects.toMatchObject({ statusCode: 404, code: "CHAT_SESSION_NOT_FOUND" });
    }
  });
});

describe("[TC-PDCOORD-307] what was not listed is not seen", () => {
  async function home(): Promise<Rig> {
    const r = await rig();
    r.sharing.on = true;
    await r.h.db.getRepository(Host).insert({ id: PERSONAL, organizationId: "personal:pat", label: "laptop" });
    await r.h.report(PERSONAL, [agentSession("$1", 50, "home")]);
    const chat = await r.chat({ host: PERSONAL, org: "personal:pat", key: "$1", created: 50, name: "home" });
    await r.service.unseen(alone());
    r.h.clock.now += 1000;
    await r.note({ host: PERSONAL, org: "personal:pat", key: "$1", name: "home", createdSession: 50, text: "a note at home" });
    await r.message(chat, "assistant", "home answer");
    return r;
  }
  const SESSION = { hostId: PERSONAL, backend: "tmux" as const, sessionKey: "$1" };

  it("[TC-PDCOORD-307] `seen` under an organization marks the answers it showed, not the personal notes", async () => {
    const r = await home();
    await r.service.see(pat, [], SESSION, new Date(r.h.clock.now));
    expect(await rows(r, alone())).toEqual([["home", false, 1, 0]]);
  });

  it("[TC-PDCOORD-307] so does seen all", async () => {
    const r = await home();
    await r.service.seeAll(pat, [], new Date(r.h.clock.now));
    expect(await rows(r, alone())).toEqual([["home", false, 1, 0]]);
    await r.service.seeAll(alone(), [], new Date(r.h.clock.now));
    expect(await rows(r, alone())).toEqual([]);
  });

  it("[TC-PDCOORD-307] seen all marks a shared host's chats by session, not its whole organization", async () => {
    const r = await rig();
    r.sharing.on = true;
    await r.h.db.getRepository(Host).insert([
      { id: OWNED, organizationId: "personal:owner", label: "owners-box" }, { id: PERSONAL, organizationId: "personal:owner", label: "owners-other" },
    ]);
    await r.h.db.getRepository(ResourceShare).insert(shareRow(OWNED, "operate"));
    await r.h.report(OWNED, [agentSession("$1", 10, "one")]);
    await r.h.report(PERSONAL, [agentSession("$2", 20, "two")]);
    const listed = await r.chat({ host: OWNED, org: "personal:owner", key: "$1", created: 10, name: "one" });
    const later = await r.chat({ host: PERSONAL, org: "personal:owner", key: "$2", created: 20, name: "two" });
    await r.service.unseen(pat, [OWNED, PERSONAL]);
    r.h.clock.now += 1000;
    await r.message(listed, "assistant", "shown");
    await r.message(later, "assistant", "not shared yet");
    await r.service.seeAll(pat, [OWNED], new Date(r.h.clock.now));
    await r.h.db.getRepository(ResourceShare).insert(shareRow(PERSONAL, "operate"));
    expect(await rows(r, pat, [OWNED, PERSONAL])).toEqual([["two", false, 0, 1]]);
  });

  it("[TC-PDCOORD-307] seen all as a first call does not go back before the first use", async () => {
    const r = await rig();
    await r.note({ text: "kept from before" });
    const { since } = await r.service.seeAll(person("newcomer"), [], new Date("1970-01-01T00:00:01Z"));
    expect(since).toBe(new Date(r.h.clock.now).toISOString());
    expect(await rows(r, person("newcomer"))).toEqual([]);
  });
});

describe("[TC-PDCOORD-289] what a chat waits for follows the connection", () => {
  it("[TC-PDCOORD-289] is told when the agent goes and comes, and the next report of an ask is told again", async () => {
    const r = await rig();
    await r.chat({ created: 100 });
    const asking = [agentSession("$3", 100, "billing", { id: "q1", kind: "question" } as never)];
    await r.chats.noteHeartbeat(HOST_A, asking);
    r.changed.length = 0;
    await r.chats.connectionChanged(HOST_A);
    expect(r.changed).toEqual([`${ORG} ${HOST_A}`]);
    await r.chats.noteHeartbeat(HOST_A, asking);
    expect(r.changed).toHaveLength(2);
    await r.chats.noteHeartbeat(HOST_A, asking);
    expect(r.changed).toHaveLength(2);
  });

  it("[TC-PDCOORD-289] keeps no ask of a chat that was disconnected", async () => {
    const r = await rig();
    const chat = await r.chat({ created: 100 });
    await r.chats.noteHeartbeat(HOST_A, [agentSession("$3", 100, "billing", { id: "q1", kind: "question" } as never)]);
    const asks = (r.chats as unknown as { asks: Map<string, string> }).asks;
    expect(asks.size).toBe(1);
    await r.chats.disconnect(pat, chat);
    expect(asks.size).toBe(0);
  });
});

describe("[TC-PDCOORD-289] the notice goes to who can read", () => {
  async function shared(): Promise<{ r: Rig; reach: ReturnType<typeof chatReach> }> {
    const r = await rig();
    r.sharing.on = true;
    await r.h.db.getRepository(Host).insert({ id: OWNED, organizationId: "personal:owner", label: "owners-box" });
    const session = { ...native(NATIVE_1, "theirs"), createdAt: 700 };
    await r.h.report(OWNED, [session as never]);
    const at = new Date(r.h.clock.now);
    await r.h.db.getRepository(Conversation).insert({
      id: randomUUID(), organizationId: "personal:owner", hostId: OWNED, backend: "native", sessionKey: NATIVE_1, sessionCreatedAt: 700, name: "theirs",
      provider: "claude", cliId: null, createdAt: at, updatedAt: at, disconnectedAt: null,
    });
    return { r, reach: chatReach(r.chats, async () => [{ hostId: OWNED }]) };
  }

  it("[TC-PDCOORD-289] one session shared to operate hears, a host shared to view does not, nor after the share ends", async () => {
    const { r, reach } = await shared();
    const shares = r.h.db.getRepository(ResourceShare);
    expect(await reach.hosts(pat)).toEqual([OWNED]);
    await shares.insert(shareRow(OWNED, "operate", NATIVE_1));
    expect(await reach.reads(pat, "personal:owner", OWNED)).toBe(true);
    expect(await reach.reads(pat, "personal:other", OWNED)).toBe(false);
    await shares.clear();
    expect(await reach.reads(pat, "personal:owner", OWNED)).toBe(false);
    await shares.insert(shareRow(OWNED, "view"));
    expect(await reach.reads(pat, "personal:owner", OWNED)).toBe(false);
  });
});

describe("[TC-PDCOORD-309] a notice costs one check", () => {
  for (const kind of ["of ended sessions", "of the running session, disconnected"] as const) {
    it(`[TC-PDCOORD-309] asks the database as often with 1 chat ${kind} as with 50`, async () => {
      const r = await rig();
      r.sharing.on = true;
      await r.h.db.getRepository(Host).insert({ id: OWNED, organizationId: "personal:owner", label: "owners-box" });
      await r.h.db.getRepository(ResourceShare).insert(shareRow(OWNED, "operate"));
      await r.h.report(OWNED, [agentSession("$1", 10, "one")]);
      const reach = chatReach(r.chats, async () => [{ hostId: OWNED }]);
      const more = async (count: number): Promise<void> => {
        for (let index = 0; index < count; index += 1) {
          await r.chat({ host: OWNED, org: "personal:owner", disconnected: true, ...(kind === "of ended sessions" ? { key: `$${index + 100}`, created: 1000 + index } : { key: "$1", created: 10 }) });
        }
      };
      const asked = async (): Promise<number> => (await statements(r.h.db, async () => {
        expect(await reach.reads(pat, "personal:owner", OWNED)).toBe(true);
      })).length;
      await r.chat({ host: OWNED, org: "personal:owner", key: "$1", created: 10 });
      await more(1);
      const one = await asked();
      await more(49);
      expect(await asked()).toBe(one);
    });
  }

  it("[TC-PDCOORD-309] the answer for one shared native session opens no other one of its host", async () => {
    const r = await rig();
    r.sharing.on = true;
    await r.h.db.getRepository(Host).insert({ id: OWNED, organizationId: "personal:owner", label: "owners-box" });
    await r.h.db.getRepository(ResourceShare).insert(shareRow(OWNED, "operate", NATIVE_1));
    await r.h.report(OWNED, [nativeAgent(NATIVE_1, 700), nativeAgent(NATIVE_2, 800)]);
    const given: string[] = [];
    // The shared one is asked about first in one round, and last in the other.
    for (const keys of [[NATIVE_1, NATIVE_2], [NATIVE_2, NATIVE_1]]) {
      await r.h.db.getRepository(Conversation).clear();
      for (const key of keys) {
        r.h.clock.now += 1;
        await r.chat({ host: OWNED, org: "personal:owner", backend: "native", key, created: key === NATIVE_1 ? 700 : 800 });
      }
      given.push(...(await r.chats.reachable(pat, [OWNED])).chats.map(({ row }) => row.sessionKey));
    }
    expect(given).toEqual([NATIVE_1, NATIVE_1]);
  });
});

describe("[TC-PDCOORD-309] limits", () => {
  it("[TC-PDCOORD-309] tells a host's new messages at once, then at most once a second, the last one included", async () => {
    const r = await rig();
    const chat = await r.chat({ created: 100 });
    const tell = (r.chats as unknown as { messageAdded(scope: string, host: string): void });
    r.changed.length = 0;
    for (let index = 0; index < 5; index += 1) tell.messageAdded(ORG, HOST_A);
    expect([chat !== "", r.changed.length]).toEqual([true, 1]);
    await Bun.sleep(1_200);
    expect(r.changed).toHaveLength(2);
    await Bun.sleep(1_200);
    expect(r.changed).toHaveLength(2);
    tell.messageAdded(ORG, HOST_A);
    expect(r.changed).toHaveLength(3);
  });

  it("[TC-PDCOORD-309] gives every running row and the newest ended ones, past 400 chats too", async () => {
    const r = await rig();
    const count = UNSEEN_ENDED + 205;
    expect((await r.service.unseen(pat)).more).toBe(false);
    for (let index = 0; index < count; index += 1) {
      if (index === UNSEEN_ENDED) expect((await r.service.unseen(pat)).more).toBe(false);
      if (index === UNSEEN_ENDED + 1) expect((await r.service.unseen(pat)).more).toBe(true);
      const id = await r.chat({ key: `$${index + 100}`, created: 1000 + index, name: `c${index}`, disconnected: true });
      r.h.clock.now += 1;
      await r.message(id, "assistant", `answer ${index}`);
    }
    await r.note({ text: "running" });
    const given = (await r.service.unseen(pat)).sessions;
    expect([given.filter((row) => row.ended).length, given.filter((row) => !row.ended).length]).toEqual([UNSEEN_ENDED, 1]);
    expect(given.filter((row) => row.ended).map((row) => row.name)).toContain(`c${count - 1}`);
    expect(given.map((row) => row.name)).not.toContain("c0");
    let listed = 0;
    for (let cursor: string | null | undefined; cursor !== null;) {
      const page = await r.service.sessions(pat, [], cursor ? { cursor } : {});
      listed += page.sessions.filter((row) => row.ended && row.answers === 1).length;
      cursor = page.next;
    }
    expect(listed).toBe(count);
  });

  it("[TC-PDCOORD-309] cuts a long text in the statement, and finds a match far into it", async () => {
    const r = await rig();
    const chat = await r.chat({ created: 100 });
    await r.message(chat, "assistant", `start ${"x ".repeat(3000)}needle ${"y".repeat(3000)}`);
    await r.note({ text: `${"z".repeat(5000)}hidden` });
    const given = (await r.service.sessions(pat)).sessions[0]!;
    expect(given.last!.text.length).toBeLessThanOrEqual(160);
    expect((await r.service.sessions(pat, [], { q: "needle" })).sessions[0]!.found!.text).toContain("needle");
    expect((await r.service.sessions(pat, [], { q: "hidden" })).sessions[0]!.found!.text).toContain("hidden");
  });

  it("[TC-PDCOORD-309] gives the words after the white space that a note or an answer begins with, searched or not", async () => {
    const r = await rig();
    const blank = " \n\t\u00a0\u3000\ufeff".repeat(150);
    const chat = await r.chat({ created: 100 });
    await r.message(chat, "assistant", `${blank}the answer`);
    expect((await r.service.unseen(pat)).sessions[0]!.last!.text).toBe("the answer");
    r.h.clock.now += 1;
    await r.note({ from: "pdmux", text: `${blank}the note`, textKo: `${blank}la note` });
    expect((await r.service.unseen(pat)).sessions[0]!.last!.text).toBe("the note");
    expect((await r.service.unseen(pat, [], "ko")).sessions[0]!.last!.text).toBe("la note");
    expect((await r.service.sessions(pat, [], { q: "the" })).sessions[0]!.found!.text).toBe("the note");
    // Found by the session's name alone, the line is the message's beginning.
    expect((await r.service.sessions(pat, [], { q: "$3" })).sessions[0]!.found!.text).toBe("the note");
  });

  it("[TC-PDCOORD-309] names at most a few hundred chats in one statement", async () => {
    const r = await rig();
    const at = new Date(r.h.clock.now);
    const chats = Array.from({ length: 1_250 }, (_, index) => ({ id: randomUUID(), index }));
    for (let start = 0; start < chats.length; start += 125) {
      const part = chats.slice(start, start + 125);
      await r.h.db.getRepository(Conversation).insert(part.map(({ id, index }) => ({
        id, organizationId: ORG, hostId: HOST_A, backend: "tmux" as const, sessionKey: `$${index + 100}`, sessionCreatedAt: 1000 + index, name: `c${index}`,
        provider: "claude" as const, cliId: null, createdAt: at, updatedAt: new Date(at.getTime() + index), disconnectedAt: at,
      })));
      await r.h.db.getRepository(ConversationMessage).insert(part.map(({ id }) => ({ id: randomUUID(), conversationId: id, eventId: id, role: "assistant" as const, text: "a", createdAt: at })));
    }
    // Two chats of one session: the newer one names the row.
    await r.h.db.getRepository(Conversation).update({ id: chats[0]!.id }, { sessionKey: "$1349", sessionCreatedAt: 2249, updatedAt: new Date(at.getTime() + 9000) });
    const newest = await r.message(chats[0]!.id, "assistant", "the newest", at.getTime() + 1);
    let given: Awaited<ReturnType<Rig["service"]["unseen"]>> | undefined;
    const sent = await statements(r.h.db, async () => { given = await r.service.unseen(pat); });
    expect(Math.max(...sent.filter((one) => one.sql.includes('FROM "conversations"')).map((one) => one.parameters))).toBeLessThan(900);
    expect(given!.sessions).toHaveLength(UNSEEN_ENDED);
    expect(given!.sessions[0]).toMatchObject({ chat: chats[0]!.id, answers: 3, last: { id: newest } });
    // Asked for in parts, they are still newest first.
    const listed = (await r.chats.reachable(pat, [], undefined, chats.map(({ id }) => id))).chats.map(({ row }) => row.id);
    expect(listed).toEqual([chats[0]!, ...chats.slice(1).reverse()].map(({ id }) => id));
  });

  it("[TC-PDCOORD-309] cuts around a match by its place in the text itself", () => {
    expect(chatLineText(`${"\u0130".repeat(300)}needle${"z".repeat(300)}`, "needle")).toContain("needle");
  });
});

describe("[TC-PDCOORD-290] a message that goes while it is read", () => {
  /** Deletes the message between the statement that found it and the one that reads its words. */
  function vanishing(r: Rig, table: "session_notes" | "conversation_messages"): void {
    const manager = r.h.db.manager;
    const query = manager.query.bind(manager);
    manager.query = (async (sql: string, parameters?: unknown[]) => {
      if (sql.includes(`FROM "${table}" WHERE "id" IN`)) await query(`DELETE FROM "${table}"`);
      return query(sql, parameters as never);
    }) as typeof manager.query;
  }

  for (const table of ["session_notes", "conversation_messages"] as const) {
    it(`[TC-PDCOORD-290] is left out, and the others are given: ${table}`, async () => {
      const r = await rig();
      const chat = await r.chat({ created: 100 });
      if (table === "session_notes") {
        await r.note({ text: "goes" });
        await r.message(await r.chat({ host: HOST_B, key: "$5", created: 200, name: "deploy" }), "assistant", "stays");
      } else {
        await r.message(chat, "assistant", "goes");
        await r.note({ host: HOST_B, key: "$5", name: "deploy", text: "stays" });
      }
      vanishing(r, table);
      expect((await r.service.unseen(pat)).sessions.map((row) => [row.name, row.last?.text])).toEqual([["deploy", "stays"]]);
    });

    it(`[TC-PDCOORD-290] leaves the session in the list and its one row, and one that waits among the unseen: ${table}`, async () => {
      for (const read of ["unseen", "sessions", "session"] as const) {
        const r = await rig();
        await r.h.report(HOST_A, [agentSession("$3", 100, "billing", { id: "q1", kind: "question" })]);
        const chat = await r.chat({ created: 100 });
        if (table === "session_notes") await r.note({ text: "goes" });
        else await r.message(chat, "assistant", "goes");
        vanishing(r, table);
        const row = read === "session" ? (await r.service.session(pat, [], A3)).session : (await r.service[read](pat)).sessions[0];
        expect(row).toMatchObject({ name: "billing", waiting: { id: "q1" }, last: null });
      }
    });
  }
});

describe("[TC-PDCOORD-290] how long things count, and what goes", () => {
  it("[TC-PDCOORD-290] counts no note or answer past the organization's retention", async () => {
    const r = await rig();
    const chat = await r.chat({ created: 100 });
    await r.note({ text: "old note" });
    await r.message(chat, "assistant", "old answer");
    expect(await rows(r)).toEqual([["billing", false, 1, 1]]);
    r.h.clock.now += 31 * DAY;
    expect(await rows(r)).toEqual([]);
    expect((await r.service.sessions(pat)).sessions.map((row) => [row.notes, row.answers, row.last])).toEqual([[0, 0, null]]);
  });

  it("[TC-PDCOORD-290] keeps a mark for the longest retention, and while any organization's since is older", async () => {
    const r = await rig();
    const marks = r.h.db.getRepository(ChatSeen);
    const insert = (userId: string, at: number) => marks.insert({ userId, ...A3, instance: 100, notesAt: new Date(at), answersAt: null });
    await insert("within", r.h.clock.now - 200 * DAY);
    await insert("past", r.h.clock.now - 366 * DAY);
    await sweepChatSeen(r.h.db, r.h.clock.now);
    expect((await marks.find()).map((row) => row.userId)).toEqual(["within"]);
    // Two organizations: the mark is newer than one's since, so it still says something.
    await r.h.db.query(`INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES ('two', 'a', '2000-01-01 00:00:00.000', '2000-01-01 00:00:00.000')`);
    await r.h.db.query(`INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES ('two', 'b', '2999-01-01 00:00:00.000', '2999-01-01 00:00:00.000')`);
    await insert("two", r.h.clock.now - DAY);
    await sweepChatSeen(r.h.db, r.h.clock.now);
    expect((await marks.find()).map((row) => row.userId).sort()).toEqual(["two", "within"]);
  });

  it("[TC-PDCOORD-290] removes the rows of a removed person and organization", async () => {
    const r = await rig();
    await r.h.db.query(`CREATE TABLE "user" ("id" varchar PRIMARY KEY)`);
    await r.h.db.query(`CREATE TABLE "organization" ("id" varchar PRIMARY KEY)`);
    await r.h.db.query(`INSERT INTO "user" VALUES ('pat')`);
    await r.h.db.query(`INSERT INTO "organization" VALUES ('${ORG}')`);
    await r.h.db.query(`DELETE FROM "chat_seen_since"`);
    for (const [userId, organizationId] of [["pat", ORG], ["pat", "personal:pat"], ["pat", OTHER_ORG], ["gone", ORG]]) {
      await r.h.db.query(`INSERT INTO "chat_seen_since" ("userId", "organizationId", "notesSince", "answersSince") VALUES ('${userId}', '${organizationId}', '2000-01-01 00:00:00.000', '2000-01-01 00:00:00.000')`);
    }
    await r.h.db.getRepository(ChatSeen).insert({ userId: "gone", ...A3, instance: 100, notesAt: new Date(r.h.clock.now), answersAt: null });
    await sweepChatSeen(r.h.db, r.h.clock.now);
    expect((await r.h.db.query(`SELECT "userId" || ' ' || "organizationId" AS "row" FROM "chat_seen_since" ORDER BY 1`) as { row: string }[]).map((one) => one.row))
      .toEqual([`pat ${ORG}`, "pat personal:pat"]);
    expect(await r.h.db.getRepository(ChatSeen).count()).toBe(0);
  });

  it("[TC-PDCOORD-289] the worker's sweep tells the scope and host of the chats it removed", async () => {
    const r = await rig();
    const chat = await r.chat({ created: 100, disconnected: true });
    await r.message(chat, "assistant", "old");
    const told: string[] = [];
    const now = r.h.clock.now + 400 * DAY;
    await sweepJob(r.h.db, { publishConversationsChanged: (scope, host) => told.push(`${scope} ${host}`) }, () => now)();
    expect(told).toEqual([`${ORG} ${HOST_A}`]);
    await sweepJob(r.h.db, null, () => now)();
  });

  it("[TC-PDCOORD-287] joins no notes of a session whose end the reader cannot see", async () => {
    const r = await rig();
    r.sharing.on = true;
    // Under an organization, the reader's own personal host is another scope: its end of a note says nothing there.
    await r.h.db.getRepository(Host).insert({ id: PERSONAL, organizationId: "personal:pat", label: "laptop" });
    const endedAt = r.h.clock.now;
    const received = await r.chat({ host: PERSONAL, org: "personal:pat", key: "$1", created: 1, name: "received", disconnected: true });
    await r.note({ host: PERSONAL, key: "$1", createdSession: 1, endedAt, from: { host: HOST_A, key: "$9" }, text: "sent into hiding" });
    const sent = await r.chat({ host: PERSONAL, org: "personal:pat", key: "$2", created: 2, name: "sent", disconnected: true });
    await r.note({ host: HOST_A, key: "$9", from: { host: PERSONAL, key: "$2" }, senderEndedAt: endedAt, senderCreated: 2, text: "from hiding" });
    for (const id of [received, sent]) await r.message(id, "assistant", "of a session that ended");
    const given = (await r.service.sessions(pat)).sessions.filter((row) => row.hostId === PERSONAL);
    expect(given.map((row) => [row.name, row.endedAt, row.chat !== null]).sort()).toEqual([["received", null, true], ["sent", null, true]]);
  });

  it("[TC-PDCOORD-309] joins the notes of an ended session past 400 ended chats", async () => {
    const r = await rig();
    const endedAt = r.h.clock.now;
    const oldest = await r.chat({ key: "$100", created: 1000, disconnected: true });
    await r.note({ key: "$100", createdSession: 1000, endedAt, at: endedAt - 10 });
    await r.message(oldest, "assistant", "answer");
    for (let index = 1; index <= 405; index += 1) {
      r.h.clock.now += 1;
      await r.message(await r.chat({ key: `$${index + 100}`, created: 1000 + index, disconnected: true }), "assistant", "answer");
    }
    // The newest message, so that the row is among the ended ones given; its chat is still the last one asked about.
    r.h.clock.now += 1;
    await r.message(oldest, "assistant", "latest");
    const given = (await r.service.unseen(pat)).sessions.filter((one) => one.sessionKey === "$100");
    expect(given.map((one) => [one.endedAt, one.notes, one.answers])).toEqual([[new Date(endedAt).toISOString(), 1, 2]]);
  });
});
