import { afterEach, describe, expect, it } from "bun:test";
import "reflect-metadata";

import { HOST_A, HOST_B, NATIVE_1 } from "../claims/testing/claims-harness";
import { ResourceShare } from "../fleet/resource-share.entity";
import { Host } from "../hosts/host.entity";
import { SessionNote } from "../notes/session-note.entity";
import { ChatSeen, NO_INSTANCE } from "./chat-seen.entity";
import type { SessionName } from "./chat.service";
import { chatRig, nativeAgent, person, type Rig } from "./testing/chat-harness";

/** A native id is given to no other session: whatever is kept of it is one row with one mark. */

const open: Rig[] = [];
afterEach(async () => {
  for (const rig of open.splice(0)) await rig.close();
});

const pat = person();
const N = { hostId: HOST_A, backend: "native" as const, sessionKey: NATIVE_1 };
const OF_N = { backend: "native" as const, key: NATIVE_1 };

async function rig(): Promise<Rig> {
  const r = await chatRig();
  open.push(r);
  await r.h.report(HOST_A, [nativeAgent(NATIVE_1, 700, "builder")]);
  await r.service.unseen(pat);
  r.h.clock.now += 1000;
  return r;
}

/** The host lists the session no more, and its open notes are closed as the notes' heartbeat closes them. */
async function end(r: Rig): Promise<number> {
  r.h.clock.now += 1000;
  await r.h.report(HOST_A, []);
  await r.h.notes.noteHeartbeat(HOST_A, [], true);
  return r.h.clock.now;
}

/** A session that received a note, sent one and answered in an AI chat, and then ended. */
async function ended(): Promise<{ r: Rig; chat: string; endedAt: number }> {
  const r = await rig();
  await r.note({ ...OF_N, name: "builder", text: "a note to it" });
  r.h.clock.now += 1;
  await r.note({ host: HOST_B, key: "$5", from: { host: HOST_A, backend: "native", key: NATIVE_1, name: "builder" }, text: "a note from it" });
  r.h.clock.now += 1;
  const chat = await r.chat({ ...OF_N, created: 700, name: "builder" });
  await r.message(chat, "assistant", "an answer");
  const endedAt = await end(r);
  r.h.clock.now += 1000;
  return { r, chat, endedAt };
}

const ofN = async (r: Rig, who = pat) => (await r.service.unseen(who)).sessions.filter((row) => row.sessionKey === NATIVE_1)
  .map((row) => [row.ended, row.endedAt === null ? null : Date.parse(row.endedAt), row.notes, row.answers]);

describe("[TC-PDCOORD-287] a native session is one session", () => {
  it("[TC-PDCOORD-287] an ended one with notes and an AI chat is one row, the same by each of its names", async () => {
    const { r, chat, endedAt } = await ended();
    expect(await ofN(r)).toEqual([[true, endedAt, 1, 1]]);
    const listed = (await r.service.sessions(pat)).sessions.filter((row) => row.sessionKey === NATIVE_1);
    expect(listed).toMatchObject([{ name: "builder", notes: 1, answers: 1, chat: null, last: { text: "an answer" }, conversations: [{ id: chat }] }]);
    for (const name of [N, { ...N, endedAt: new Date(endedAt) }, { chat }]) {
      expect((await r.service.session(pat, [], name)).session).toEqual(listed[0]!);
    }
  });

  for (const by of ["its parts", "its end", "a chat"] as const) {
    it(`[TC-PDCOORD-287] an ended one is seen whole when it is named by ${by}, with one mark`, async () => {
      const { r, chat, endedAt } = await ended();
      const name: SessionName = by === "its parts" ? N : by === "its end" ? { ...N, endedAt: new Date(endedAt) } : { chat };
      const at = new Date(r.h.clock.now);
      expect((await r.service.see(pat, [], name, at)).seenAt).toBe(at.toISOString());
      expect(await ofN(r)).toEqual([]);
      expect(await r.h.db.getRepository(ChatSeen).find()).toMatchObject([{ ...N, instance: NO_INSTANCE, notesAt: at, answersAt: at }]);
    });
  }

  it("[TC-PDCOORD-287] what was seen while it ran stays seen when it ends", async () => {
    const r = await rig();
    await r.note({ ...OF_N, text: "while it ran" });
    const chat = await r.chat({ ...OF_N, created: 700 });
    await r.message(chat, "assistant", "while it ran");
    expect(await ofN(r)).toEqual([[false, null, 1, 1]]);
    await r.service.see(pat, [], N, new Date(r.h.clock.now));
    await end(r);
    expect(await ofN(r)).toEqual([]);
  });

  it("[TC-PDCOORD-287] seen all marks one of a shared host as the list reads it", async () => {
    const r = await rig();
    r.sharing.on = true;
    const hostId = "88888888-8888-4888-8888-888888888888";
    await r.h.db.getRepository(Host).insert({ id: hostId, organizationId: "personal:owner", label: "owners-box" });
    await r.h.db.getRepository(ResourceShare).insert({
      resourceType: "session", hostId, sessionKey: NATIVE_1, homeScope: "personal:owner", teamId: "t1", grantedBy: "owner", ownerTeamMemberId: "m1", level: "operate",
    });
    await r.h.report(hostId, [nativeAgent(NATIVE_1, 700)]);
    const chat = await r.chat({ ...OF_N, host: hostId, org: "personal:owner", created: 700 });
    await r.service.unseen(pat, [hostId]);
    r.h.clock.now += 1000;
    await r.message(chat, "assistant", "an answer");
    expect((await r.service.unseen(pat, [hostId])).sessions).toHaveLength(1);
    await r.service.seeAll(pat, [hostId], new Date(r.h.clock.now));
    expect((await r.service.unseen(pat, [hostId])).sessions).toEqual([]);
  });

  it("[TC-PDCOORD-287] a new shell under the id after its machine restarted is the same session", async () => {
    const r = await rig();
    const before = await r.chat({ ...OF_N, created: 700, name: "builder", disconnected: true });
    await r.message(before, "assistant", "from the first shell");
    await r.note({ ...OF_N, text: "to the first shell" });
    await end(r);
    r.h.clock.now += 1000;
    await r.h.report(HOST_A, [nativeAgent(NATIVE_1, 900, "builder")]);
    const now = await r.chat({ ...OF_N, created: 900, name: "builder" });
    await r.message(now, "assistant", "from the second shell");
    await r.note({ ...OF_N, text: "to the second shell" });
    expect(await ofN(r)).toEqual([[false, null, 2, 2]]);
    const row = (await r.service.session(pat, [], { chat: before })).session!;
    expect(row.conversations.map((one) => one.id).sort()).toEqual([before, now].sort());
    expect(row).toEqual((await r.service.session(pat, [], N)).session!);
    // Its second end is the one it has, in the short read too, where only the first end's note is unseen.
    const last = await end(r);
    await r.h.db.getRepository(SessionNote).update({ text: "to the second shell" }, { senderKey: "person:pat" });
    expect(await ofN(r)).toEqual([[true, last, 1, 2]]);
    expect((await r.service.session(pat, [], N)).session).toMatchObject({ ended: true, endedAt: new Date(last).toISOString() });
  });

  it("[TC-PDCOORD-287] one that its host does not list runs as long as its notes are open, and its chat with it", async () => {
    const r = await rig();
    await r.note({ ...OF_N, text: "open" });
    const chat = await r.chat({ ...OF_N, created: 700 });
    await r.message(chat, "assistant", "an answer");
    await r.h.report(HOST_A, []);
    expect(await ofN(r)).toEqual([[false, null, 1, 1]]);
  });

  it("[TC-PDCOORD-287] an ended one without notes is named by its newest chat, or its parts", async () => {
    const r = await rig();
    const chat = await r.chat({ ...OF_N, created: 700, disconnected: true });
    await r.message(chat, "assistant", "an answer");
    await end(r);
    const byParts = (await r.service.session(pat, [], N)).session!;
    expect(byParts).toMatchObject({ ended: true, endedAt: null, chat, answers: 1 });
    expect((await r.service.session(pat, [], { chat })).session).toEqual(byParts);
  });
});

describe("[TC-PDCOORD-294] search in a native session", () => {
  it("[TC-PDCOORD-294] finds an ended one once, by its note, its answer and its name", async () => {
    const { r, endedAt } = await ended();
    for (const [q, found] of [["note to", "a note to it"], ["an answer", "an answer"], ["builder", "a note from it"]] as const) {
      const rows = (await r.service.sessions(pat, [], { q })).sessions.filter((row) => row.sessionKey === NATIVE_1);
      expect(rows.map((row) => [row.endedAt, row.found?.text, row.conversations.length])).toEqual([[new Date(endedAt).toISOString(), found, 1]]);
    }
  });
});
