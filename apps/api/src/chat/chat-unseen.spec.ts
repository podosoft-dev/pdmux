import { afterEach, describe, expect, it } from "bun:test";
import "reflect-metadata";

import { HOST_A, HOST_B, HOST_X, ORG, OTHER_ORG } from "../claims/testing/claims-harness";
import { ResourceShare } from "../fleet/resource-share.entity";
import { Host } from "../hosts/host.entity";
import { SessionNote } from "../notes/session-note.entity";
import { sweepChatSeen } from "./chat-retention";
import { ChatSeen } from "./chat-seen.entity";
import { agentSession, chatRig, person, type Rig } from "./testing/chat-harness";

/** What a person has not seen: what it counts, whose it is, and what it is allowed to show. */

const open: Rig[] = [];
afterEach(async () => {
  for (const rig of open.splice(0)) await rig.close();
});

const DAY = 86_400_000;
const pat = person();
const A3 = { hostId: HOST_A, backend: "tmux" as const, sessionKey: "$3" };

/** A rig whose two reported sessions are counted from now: Pat looked once. */
async function rig(): Promise<Rig> {
  const r = await chatRig();
  open.push(r);
  await r.h.report(HOST_A, [agentSession("$3", 100, "billing")]);
  await r.h.report(HOST_B, [agentSession("$5", 200, "deploy")]);
  await r.service.unseen(pat);
  r.h.clock.now += 1000;
  return r;
}

const counts = async (r: Rig, who = pat, hosts: string[] = []) =>
  (await r.service.unseen(who, hosts)).sessions.map((row) => [row.name, row.notes, row.answers]).sort();

describe("[TC-PDCOORD-280] unseen counts what a session received and what its AI answered", () => {
  it("[TC-PDCOORD-280] counts received notes and answers, not the session's own, the caller's, or prompts", async () => {
    const r = await rig();
    await r.note({ text: "one" });
    await r.note({ from: "pdmux" });
    await r.note({ from: { host: HOST_B, key: "$5", name: "deploy" } });
    await r.note({ from: { person: "pat" } });
    await r.note({ host: HOST_B, key: "$5", name: "deploy", from: { host: HOST_A, key: "$3", name: "billing" } });
    const chat = await r.chat({ created: 100 });
    await r.message(chat, "user", "my prompt");
    await r.message(chat, "assistant", "an answer");
    r.h.clock.now += 1;
    await r.message(chat, "assistant", "another answer");
    expect(await counts(r)).toEqual([["billing", 3, 2], ["deploy", 1, 0]]);
    const row = (await r.service.unseen(pat)).sessions.find((one) => one.name === "billing")!;
    expect(row).toMatchObject({ hostId: HOST_A, hostLabel: "build-01", ended: false, endedAt: null, waiting: null });
    expect(row.last).toMatchObject({ kind: "answer", text: "another answer" });
  });

  it("[TC-PDCOORD-280] previews the newest unseen note with its ends, a waiting session appearing with no message", async () => {
    const r = await rig();
    await r.note({ from: { host: HOST_B, key: "$5", name: "deploy" }, text: "look\n\n  at   this" });
    const chat = await r.chat({ created: 100 });
    expect((await r.service.unseen(pat)).sessions[0]!.last).toMatchObject({
      kind: "note", direction: "received", text: "look at this", from: { kind: "session", hidden: false, name: "deploy" },
    });
    await r.service.see(pat, [], A3, new Date(r.h.clock.now));
    expect(await counts(r)).toEqual([]);
    await r.h.report(HOST_A, [agentSession("$3", 100, "billing", { id: "q1", kind: "question" })]);
    expect((await r.service.unseen(pat)).sessions).toMatchObject([{ name: "billing", notes: 0, answers: 0, waiting: { kind: "question", id: "q1" }, last: null }]);
    expect((await r.service.session(pat, [], A3)).session!.conversations.map((one) => one.id)).toEqual([chat]);
  });
});

describe("[TC-PDCOORD-281] the session's reading and a person's are apart", () => {
  it("[TC-PDCOORD-281] keeps a person's count when the session reads, and marks nothing read when the person looks", async () => {
    const r = await rig();
    await r.note({ text: "for the session" });
    await r.h.notes.ackAll(ORG, A3);
    await r.h.db.getRepository(SessionNote).update({ sessionKey: "$3" }, { readAt: new Date(r.h.clock.now), readBy: "session" });
    expect(await counts(r)).toEqual([["billing", 1, 0]]);
    await r.h.db.getRepository(SessionNote).update({ sessionKey: "$3" }, { readAt: null, readBy: null });
    await r.service.see(pat, [], A3, new Date(r.h.clock.now));
    expect(await counts(r)).toEqual([]);
    expect((await r.h.db.getRepository(SessionNote).find()).map((note) => note.readAt)).toEqual([null]);
  });
});

describe("[TC-PDCOORD-282] each person has their own count", () => {
  it("[TC-PDCOORD-282] another person of the organization looking changes nothing", async () => {
    const r = await rig();
    const sam = person("sam");
    await r.service.unseen(sam);
    r.h.clock.now += 1000;
    await r.note();
    expect(await counts(r)).toEqual([["billing", 1, 0]]);
    await r.service.see(sam, [], A3, new Date(r.h.clock.now));
    await r.service.seeAll(sam, [], new Date(r.h.clock.now));
    expect(await counts(r, sam)).toEqual([]);
    expect(await counts(r)).toEqual([["billing", 1, 0]]);
  });
});

describe("[TC-PDCOORD-283] the seen time only goes forward", () => {
  it("[TC-PDCOORD-283] ignores an older time and stores a time ahead as now, on both the session and seen-all", async () => {
    const r = await rig();
    await r.note();
    const at = r.h.clock.now;
    expect((await r.service.see(pat, [], A3, new Date(at))).seenAt).toBe(new Date(at).toISOString());
    expect((await r.service.see(pat, [], A3, new Date(at - 60_000))).seenAt).toBe(new Date(at).toISOString());
    expect(await counts(r)).toEqual([]);
    expect((await r.service.see(pat, [], A3, new Date(at + DAY))).seenAt).toBe(new Date(at).toISOString());
    expect(r.seen).toEqual(["pat"]);
    expect((await r.service.seeAll(pat, [], new Date(at + DAY))).since).toBe(new Date(at).toISOString());
    expect((await r.service.seeAll(pat, [], new Date(at - DAY))).since).toBe(new Date(at).toISOString());
    expect(r.seen).toEqual(["pat", "pat"]);
  });

  it("[TC-PDCOORD-283] answers how far the whole row was seen where its notes were seen further than its answers", async () => {
    const r = await rig();
    const at = r.h.clock.now;
    await r.note({ at });
    r.h.clock.now = at + 9000;
    await r.service.see(pat, [], A3, new Date(at + 9000));
    await r.message(await r.chat({ created: 100 }), "assistant", "an answer", at);
    expect((await r.service.see(pat, [], A3, new Date(at + 5000))).seenAt).toBe(new Date(at + 5000).toISOString());
    expect((await r.service.see(pat, [], A3, new Date(at + 1000))).seenAt).toBe(new Date(at + 5000).toISOString());
  });
});

describe("[TC-PDCOORD-284] counting starts at the first look", () => {
  it("[TC-PDCOORD-284] shows nothing old, then what comes after, and a second organization from its own first look", async () => {
    const r = await chatRig();
    open.push(r);
    await r.h.report(HOST_A, [agentSession("$3", 100, "billing")]);
    await r.note({ text: "old" });
    const chat = await r.chat({ created: 100 });
    await r.message(chat, "assistant", "old answer");
    r.h.clock.now += 1000;
    expect(await counts(r)).toEqual([]);
    r.h.clock.now += 1000;
    await r.note({ text: "new" });
    expect(await counts(r)).toEqual([["billing", 1, 0]]);
    // A second organization joined later: its old messages are not new either.
    await r.note({ host: HOST_X, org: OTHER_ORG, key: "$7", text: "old there" });
    r.h.clock.now += 1000;
    const there = person("pat", OTHER_ORG);
    expect(await counts(r, there)).toEqual([]);
    r.h.clock.now += 1000;
    await r.note({ host: HOST_X, org: OTHER_ORG, key: "$7", text: "new there" });
    expect(await counts(r, there)).toEqual([["$7", 1, 0]]);
    expect(await counts(r)).toEqual([["billing", 1, 0]]);
  });

  it("[TC-PDCOORD-284] an administrator looking as a person writes nothing and counts from now", async () => {
    const r = await chatRig();
    open.push(r);
    const as = person("pat", ORG, { impersonatedBy: "boss" });
    await r.note();
    expect((await r.service.unseen(as)).sessions).toEqual([]);
    expect(await r.h.db.query(`SELECT * FROM "chat_seen_since"`)).toHaveLength(0);
    await expect(r.service.see(as, [], A3, new Date())).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    await expect(r.service.seeAll(as, [], new Date())).rejects.toMatchObject({ statusCode: 403, code: "FORBIDDEN" });
    expect(await r.h.db.getRepository(ChatSeen).count()).toBe(0);
  });
});

describe("[TC-PDCOORD-285] who reads what is the rule of the notes and the chats", () => {
  const SECRET = "vault path kv/team/deploy";

  it("[TC-PDCOORD-285] gives nothing of another organization, and hides an end that is in one", async () => {
    const r = await rig();
    await r.note({ host: HOST_X, org: OTHER_ORG, key: "$7", text: SECRET });
    await r.note({ from: { host: HOST_X, key: "$7", name: "secretsession" }, text: "from elsewhere" });
    // A note of this organization received on a host that is no longer in it.
    await r.note({ host: HOST_X, key: "$7", from: { host: HOST_A, key: "$3", name: "billing" }, text: "sent out" });
    const rows = (await r.service.unseen(pat)).sessions;
    expect(rows).toMatchObject([{ name: "billing", notes: 1, last: { from: { kind: "session", hidden: true } } }]);
    const listed = await r.service.sessions(pat);
    expect(listed.sessions.map((row) => row.name)).toEqual(["billing"]);
    expect(JSON.stringify([rows, listed])).not.toContain("secretsession");
    expect(JSON.stringify([rows, listed])).not.toContain(SECRET);
    expect((await r.service.sessions(pat, [], { q: "secretsession" })).sessions).toEqual([]);
    await expect(r.service.see(pat, [], { hostId: HOST_X, backend: "tmux", sessionKey: "$7" }, new Date())).rejects.toMatchObject({ statusCode: 404 });
  });

  it("[TC-PDCOORD-285] a shared host's chat is read only with operate, and the share opens no notes", async () => {
    const r = await rig();
    const SHARED = "88888888-8888-4888-8888-888888888888";
    await r.h.db.getRepository(Host).insert({ id: SHARED, organizationId: "personal:owner", label: "owners-box" });
    await r.h.report(SHARED, [agentSession("$7", 700, "theirs")]);
    const chat = await r.chat({ host: SHARED, org: "personal:owner", key: "$7", created: 700, name: "theirs" });
    const key = { hostId: SHARED, backend: "tmux" as const, sessionKey: "$7" };
    const share = { resourceType: "host" as const, hostId: SHARED, homeScope: "personal:owner", teamId: "t1", grantedBy: "owner", ownerTeamMemberId: "m1" };
    r.sharing.on = true;
    await r.h.db.getRepository(ResourceShare).insert({ ...share, level: "view" });
    await r.service.unseen(pat, [SHARED]);
    r.h.clock.now += 1000;
    await r.message(chat, "assistant", SECRET);
    await r.note({ host: SHARED, org: "personal:owner", key: "$7", text: "their note" });
    // Shared to look: no chat text, no count, no seen time.
    expect(await counts(r, pat, [SHARED])).toEqual([]);
    expect(JSON.stringify(await r.service.sessions(pat, [SHARED]))).not.toContain(SECRET);
    await expect(r.service.see(pat, [SHARED], key, new Date())).rejects.toMatchObject({ statusCode: 404 });
    // Shared to operate: the chat, and still no note.
    await r.h.db.getRepository(ResourceShare).update({ hostId: SHARED }, { level: "operate" });
    expect(await counts(r, pat, [SHARED])).toEqual([["theirs", 0, 1]]);
    await r.service.see(pat, [SHARED], key, new Date(r.h.clock.now));
    expect(await counts(r, pat, [SHARED])).toEqual([]);
    r.h.clock.now += 1000;
    await r.message(chat, "assistant", "more");
    // A person without the share in their list reads nothing of it.
    expect(await counts(r, pat, [])).toEqual([]);
  });

  it("[TC-PDCOORD-285] counts the personal scope beside the active organization, and only for that person", async () => {
    const r = await rig();
    r.sharing.on = true;
    const PERSONAL = "99999999-9999-4999-8999-999999999999";
    await r.h.db.getRepository(Host).insert({ id: PERSONAL, organizationId: "personal:pat", label: "laptop" });
    await r.h.report(PERSONAL, [agentSession("$1", 50, "home")]);
    const chat = await r.chat({ host: PERSONAL, org: "personal:pat", key: "$1", created: 50, name: "home" });
    await r.service.unseen(pat);
    r.h.clock.now += 1000;
    await r.message(chat, "assistant", "mine");
    expect(await counts(r)).toEqual([["home", 0, 1]]);
    const sam = person("sam");
    await r.service.unseen(sam);
    r.h.clock.now += 1000;
    await r.message(chat, "assistant", "still mine");
    expect(await counts(r, sam)).toEqual([]);
    await expect(r.service.see(sam, [], { hostId: PERSONAL, backend: "tmux", sessionKey: "$1" }, new Date())).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe("[TC-PDCOORD-287] a tmux id used again is another session", () => {
  it("[TC-PDCOORD-287] keeps the earlier session's notes and chats out of the running one, on their own ended row", async () => {
    const r = await rig();
    const before = r.h.clock.now;
    const old = await r.chat({ created: 100, name: "billing" });
    await r.message(old, "assistant", "from the old session");
    await r.note({ name: "billing", createdSession: 100, text: "old note" });
    r.h.clock.now += 5000;
    await r.h.db.getRepository(SessionNote).update({ sessionKey: "$3" }, { sessionEndedAt: new Date(r.h.clock.now) });
    await r.h.report(HOST_A, [agentSession("$3", 500, "reports")]);
    await r.note({ name: "reports", createdSession: 500, text: "new note" });
    const rows = (await r.service.unseen(pat)).sessions;
    expect(rows.map((row) => [row.name, row.ended, row.notes, row.answers, row.last!.text])).toEqual([
      ["reports", false, 1, 0, "new note"],
      ["billing", true, 1, 1, "old note"],
    ]);
    expect(rows[1]!.endedAt).toBe(new Date(before + 5000).toISOString());
    const listed = (await r.service.sessions(pat)).sessions;
    expect(listed.map((row) => [row.name, row.conversations.map((chat) => chat.id)])).toEqual([["reports", []], ["billing", [old]]]);
  });

  it("[TC-PDCOORD-287] an ended chat without notes is a row of its own, and one of a session with only seen notes joins it", async () => {
    const r = await rig();
    const lone = await r.chat({ key: "$9", created: 1, name: "lone" });
    await r.message(lone, "assistant", "x");
    expect((await r.service.unseen(pat)).sessions).toMatchObject([{ name: "lone", ended: true, endedAt: null }]);
    const joined = await r.chat({ key: "$8", created: 2, name: "joined" });
    const endedAt = r.h.clock.now;
    await r.note({ key: "$8", name: "joined", createdSession: 2, endedAt, at: endedAt - 500 });
    await r.service.see(pat, [], { hostId: HOST_A, backend: "tmux", sessionKey: "$8", endedAt: new Date(endedAt) }, new Date(endedAt));
    r.h.clock.now += 1000;
    await r.message(joined, "assistant", "y");
    const row = (await r.service.unseen(pat)).sessions.find((one) => one.name === "joined")!;
    expect(row).toMatchObject({ ended: true, endedAt: new Date(endedAt).toISOString(), answers: 1, notes: 0 });
  });
});

describe("[TC-PDCOORD-299] seen all", () => {
  it("[TC-PDCOORD-299] empties every count up to the time the screen showed, and counts what comes after", async () => {
    const r = await rig();
    await r.note();
    await r.note({ host: HOST_B, key: "$5", name: "deploy" });
    const chat = await r.chat({ created: 100 });
    await r.message(chat, "assistant", "a");
    const { asOf } = await r.service.unseen(pat);
    r.h.clock.now += 1000;
    await r.note({ text: "after the screen was read" });
    expect((await r.service.seeAll(pat, [], new Date(asOf))).since).toBe(asOf);
    expect(await counts(r)).toEqual([["billing", 1, 0]]);
    expect(r.seen).toEqual(["pat"]);
  });
});

describe("[TC-PDCOORD-290] rows that say nothing are removed", () => {
  it("[TC-PDCOORD-290] drops seen rows past the longest retention or covered by since, never unseeing a message", async () => {
    const r = await rig();
    await r.note();
    await r.service.see(pat, [], A3, new Date(r.h.clock.now));
    // Somebody who never looked at a list: nothing but the age can say their row is of no use.
    const long = new Date(r.h.clock.now - 400 * DAY);
    await r.h.db.getRepository(ChatSeen).insert({ userId: "never", ...A3, sessionKey: "$4", instance: 100, notesAt: long, answersAt: null });
    const seen = r.h.db.getRepository(ChatSeen);
    await sweepChatSeen(r.h.db, r.h.clock.now);
    expect((await seen.find()).map((row) => row.sessionKey)).toEqual(["$3"]);
    expect(await counts(r)).toEqual([]);
    r.h.clock.now += 1000;
    await r.service.seeAll(pat, [], new Date(r.h.clock.now));
    await r.chats.sweep();
    expect(await seen.count()).toBe(0);
    expect(await counts(r)).toEqual([]);
  });

  it("[TC-PDCOORD-290] removes the rows of a removed host", async () => {
    const r = await rig();
    await r.service.see(pat, [], A3, new Date(r.h.clock.now));
    await r.h.db.getRepository(Host).delete({ id: HOST_A });
    expect(await r.h.db.getRepository(ChatSeen).count()).toBe(0);
  });
});

describe("[TC-PDCOORD-304] a waiting session says what it asks", () => {
  const asking = async (r: Rig, ask: Record<string, unknown>) => {
    await r.h.report(HOST_A, [agentSession("$3", 100, "billing", ask as never)]);
    return (await r.service.unseen(pat)).sessions[0]!.waiting!;
  };

  it("[TC-PDCOORD-304] gives the tool and the text, or the one question, as one cut line, and another id for another ask", async () => {
    const r = await rig();
    await r.chat({ created: 100 });
    const permission = await asking(r, { id: "a1", kind: "permission", tool: "Bash", text: "git push\n  --tags", questions: [] });
    expect(permission).toEqual({ kind: "permission", id: "a1", text: "Bash: git push --tags" });
    const question = await asking(r, { id: "a2", kind: "question", text: "", questions: [{ text: "Which branch?", options: [] }] });
    expect(question).toEqual({ kind: "question", id: "a2", text: "Which branch?" });
    const long = await asking(r, { id: "a3", kind: "plan", text: `${"p".repeat(159)}\u{1F600}${"q".repeat(500)}`, questions: [] });
    expect(long.text).toBe(`${"p".repeat(159)}\u{1F600}`);
    expect((await r.service.sessions(pat)).sessions[0]!.waiting).toEqual(long);
  });

  it("[TC-PDCOORD-304] tells one ask from the next where the agent gives no id, and says so to screens", async () => {
    const r = await rig();
    await r.chat({ created: 100 });
    const first = await asking(r, { kind: "question", text: "one?", questions: [] });
    const second = await asking(r, { kind: "question", text: "two?", questions: [] });
    expect(first.id).not.toBe(second.id);
    expect((await asking(r, { kind: "question", text: "two?", questions: [] })).id).toBe(second.id);
    for (const text of ["one?", "one?", "two?"]) {
      await r.chats.noteHeartbeat(HOST_A, [agentSession("$3", 100, "billing", { kind: "question", text, questions: [] } as never)]);
    }
    expect(r.changed).toHaveLength(2);
  });

  it("[TC-PDCOORD-304] gives nothing of what is asked to somebody who does not read the chat", async () => {
    const r = await rig();
    await r.chat({ created: 100 });
    await r.h.report(HOST_A, [agentSession("$3", 100, "billing", { id: "a", kind: "question", text: "secret?", questions: [] } as never)]);
    const there = person("pat", OTHER_ORG);
    expect(JSON.stringify([await r.service.unseen(there), await r.service.sessions(there)])).not.toContain("secret");
  });
});

describe("[TC-PDCOORD-305] the one row of a session", () => {
  const get = async (r: Rig, endedAt?: number, ref = A3, who = pat) =>
    (await r.service.session(who, [], endedAt === undefined ? ref : { ...ref, endedAt: new Date(endedAt) })).session;

  it("[TC-PDCOORD-305] is null before there is anything, and lists a chat that holds no message yet", async () => {
    const r = await rig();
    expect(await get(r)).toBeNull();
    const chat = await r.chat({ created: 100 });
    expect(await get(r)).toMatchObject({ name: "billing", last: null, ended: false, conversations: [{ id: chat }] });
  });

  it("[TC-PDCOORD-305] never gives the running session an earlier one of its id, and gives the ended one by its time", async () => {
    const r = await rig();
    const endedAt = r.h.clock.now;
    const old = await r.chat({ created: 1, disconnected: true });
    await r.note({ createdSession: 1, endedAt, at: endedAt - 10, text: "old received" });
    await r.note({ host: HOST_B, key: "$5", from: { host: HOST_A, key: "$3" }, senderEndedAt: endedAt, at: endedAt - 5, text: "old sent" });
    await r.message(old, "assistant", "old answer", endedAt - 20);
    r.h.clock.now += 1000;
    expect(await get(r)).toBeNull();
    expect(await get(r, endedAt)).toMatchObject({ ended: true, endedAt: new Date(endedAt).toISOString(), last: { text: "old sent", direction: "sent" }, conversations: [{ id: old }] });
    expect(await get(r, endedAt - 1)).toBeNull();
    await r.note({ text: "running" });
    await r.note({ host: HOST_B, key: "$5", name: "deploy", text: "another session" });
    const running = (await get(r))!;
    expect(running).toMatchObject({ notes: 1, answers: 0, last: { text: "running" }, conversations: [] });
    expect(running).toEqual((await r.service.sessions(pat)).sessions.find((row) => row.hostId === HOST_A && !row.ended)!);
  });

  it("[TC-PDCOORD-305] answers 404 where nothing of the session can be read, and moves nothing", async () => {
    const r = await rig();
    await r.note({ host: HOST_X, org: OTHER_ORG, key: "$7" });
    await expect(get(r, undefined, { hostId: HOST_X, backend: "tmux", sessionKey: "$7" })).rejects.toMatchObject({ statusCode: 404, code: "CHAT_SESSION_NOT_FOUND" });
    expect(await r.h.db.getRepository(ChatSeen).count()).toBe(0);
  });
});

describe("[TC-PDCOORD-305] a session named by one of its chats", () => {
  it("[TC-PDCOORD-305] answers two ended sessions without notes and the running one of one tmux id, each with its own", async () => {
    const r = await rig();
    const first = await r.chat({ created: 1, name: "first", disconnected: true });
    r.h.clock.now += 10;
    const older = await r.chat({ created: 2, name: "second", disconnected: true });
    r.h.clock.now += 10;
    const second = await r.chat({ created: 2, name: "second", disconnected: true });
    r.h.clock.now += 10;
    const running = await r.chat({ created: 100, name: "billing" });
    await r.message(first, "assistant", "first words");
    await r.message(older, "assistant", "second older words", r.h.clock.now - 1);
    await r.message(second, "assistant", "second words");
    await r.message(running, "assistant", "running words");
    const rows = (await r.service.sessions(pat)).sessions;
    expect(rows.map((row) => [row.name, row.ended, row.endedAt, row.chat]).sort()).toEqual([
      ["billing", false, null, null], ["first", true, null, first], ["second", true, null, second],
    ]);
    expect((await r.service.unseen(pat)).sessions.map((row) => row.chat).sort()).toEqual([first, second, null].sort());
    const of = async (chat: string) => (await r.service.session(pat, [], { chat })).session!;
    for (const [chat, words, chats] of [[first, "first words", [first]], [second, "second words", [second, older]], [older, "second words", [second, older]], [running, "running words", [running]]] as const) {
      const row = await of(chat);
      expect([row.last!.text, row.conversations.map((one) => one.id).sort()]).toEqual([words, [...chats].sort()]);
    }
    expect((await of(running)).ended).toBe(false);
  });

  it("[TC-PDCOORD-305] joins the notes of the session, and answers 404 for a chat that cannot be read or is gone", async () => {
    const r = await rig();
    const endedAt = r.h.clock.now;
    const chat = await r.chat({ created: 1, disconnected: true });
    await r.note({ createdSession: 1, endedAt, at: endedAt - 10, text: "its note" });
    expect((await r.service.session(pat, [], { chat })).session).toMatchObject({
      endedAt: new Date(endedAt).toISOString(), chat: null, last: { text: "its note" }, conversations: [{ id: chat }],
    });
    const theirs = await r.chat({ host: HOST_X, org: OTHER_ORG, key: "$7", created: 700 });
    for (const id of [theirs, "77777777-7777-4777-8777-777777777777"]) {
      await expect(r.service.session(pat, [], { chat: id })).rejects.toMatchObject({ statusCode: 404, code: "CHAT_SESSION_NOT_FOUND" });
    }
  });
});
