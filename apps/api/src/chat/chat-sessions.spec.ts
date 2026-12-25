import { afterEach, describe, expect, it } from "bun:test";
import "reflect-metadata";

import { HOST_A, HOST_B } from "../claims/testing/claims-harness";
import { chatLineText, LINE_LENGTH, SESSIONS_PAGE, type SessionRow } from "./chat.service";
import { agentSession, chatRig, person, type Rig } from "./testing/chat-harness";

/** The list of sessions: its order, its search, its filters and its pages. */

const open: Rig[] = [];
afterEach(async () => {
  for (const rig of open.splice(0)) await rig.close();
});

const pat = person();

async function rig(): Promise<Rig> {
  const r = await chatRig();
  open.push(r);
  await r.h.report(HOST_A, [agentSession("$3", 100, "billing"), agentSession("$4", 101, "Reports")]);
  await r.h.report(HOST_B, [agentSession("$5", 200, "deploy")]);
  await r.service.unseen(pat);
  r.h.clock.now += 1000;
  return r;
}

const names = (rows: readonly SessionRow[]): string[] => rows.map((row) => row.name);

describe("[TC-PDCOORD-292] a message's line is cut by code points", () => {
  it("[TC-PDCOORD-292] splits neither an emoji nor a mark from its character at the cut", () => {
    const emoji = chatLineText(`${"a".repeat(LINE_LENGTH - 1)}\u{1F600}tail`);
    expect(emoji).toBe(`${"a".repeat(LINE_LENGTH - 1)}\u{1F600}`);
    const before = chatLineText(`${"a".repeat(LINE_LENGTH)}\u{1F600}`);
    expect(before).toBe("a".repeat(LINE_LENGTH));
    // A combining acute on the character at the cut goes with it, not alone.
    const marked = chatLineText(`${"a".repeat(LINE_LENGTH - 1)}e\u0301 and more`);
    expect(marked).toBe("a".repeat(LINE_LENGTH - 1));
    expect(chatLineText("one\n\n\ttwo   three")).toBe("one two three");
  });

  it("[TC-PDCOORD-292] cuts around a match, and does not begin with a mark", () => {
    const text = `${"b".repeat(400)} needle ${"c".repeat(400)}`;
    const line = chatLineText(text, "NEEDLE");
    expect(line).toContain("needle");
    expect(Array.from(line)).toHaveLength(LINE_LENGTH);
    expect(line.startsWith("b")).toBe(true);
    const marked = `${"x".repeat(100)}e\u0301${"y".repeat(39)}needle${"z".repeat(300)}`;
    expect(chatLineText(marked, "needle").startsWith("e\u0301")).toBe(true);
    const emoji = `${"x".repeat(100)}\u{1F600}${"y".repeat(39)}needle${"z".repeat(300)}`;
    expect(chatLineText(emoji, "needle").startsWith("\u{1F600}")).toBe(true);
    expect(chatLineText(`short needle`, "needle")).toBe("short needle");
  });

  it("[TC-PDCOORD-292] cuts the preview of a note and of an answer", async () => {
    const r = await rig();
    await r.note({ text: `${"n".repeat(LINE_LENGTH - 1)}\u{1F600}${"m".repeat(1000)}` });
    const chat = await r.chat({ key: "$4", created: 101, name: "Reports" });
    await r.message(chat, "assistant", `${"p".repeat(LINE_LENGTH - 1)}e\u0301${"q".repeat(5000)}`);
    const rows = (await r.service.unseen(pat)).sessions;
    expect(rows.map((row) => row.last!.text).sort()).toEqual([`${"n".repeat(LINE_LENGTH - 1)}\u{1F600}`, "p".repeat(LINE_LENGTH - 1)].sort());
  });
});

describe("[TC-PDCOORD-294] search", () => {
  async function filled(): Promise<Rig> {
    const r = await rig();
    await r.note({ text: "the invoices are ready" });
    r.h.clock.now += 1;
    await r.note({ text: "a later note about something else" });
    r.h.clock.now += 1;
    const chat = await r.chat({ key: "$4", created: 101, name: "Reports" });
    await r.message(chat, "user", `${"long ".repeat(100)}100% of the TOTAL_1 and \\ back`);
    await r.note({ host: HOST_B, key: "$5", name: "deploy", text: "nothing to see" });
    return r;
  }

  it("[TC-PDCOORD-294] finds by session name, host label, note text and AI text, with the matching message", async () => {
    const r = await filled();
    const search = async (q: string) => (await r.service.sessions(pat, [], { q })).sessions;
    expect(names(await search("BILLING"))).toEqual(["billing"]);
    expect((await search("BILLING"))[0]!.found).toBeUndefined();
    expect(names(await search("build-02"))).toEqual(["deploy"]);
    const invoices = await search("invoices");
    expect(invoices).toMatchObject([{ name: "billing", last: { text: "a later note about something else" }, found: { kind: "note", text: "the invoices are ready" } }]);
    const total = await search("total_1");
    expect(names(total)).toEqual(["Reports"]);
    expect(total[0]!.found).toMatchObject({ kind: "prompt" });
    expect(total[0]!.found!.text).toContain("TOTAL_1");
    expect(await search("no such words")).toEqual([]);
  });

  it("[TC-PDCOORD-294] takes %, _ and the escape literally", async () => {
    const r = await filled();
    const search = async (q: string) => names((await r.service.sessions(pat, [], { q })).sessions);
    expect(await search("100%")).toEqual(["Reports"]);
    expect(await search("100_")).toEqual([]);
    expect(await search("TOTAL%1")).toEqual([]);
    expect(await search("\\ back")).toEqual(["Reports"]);
    expect(await search("the invoices%")).toEqual([]);
  });

  it("[TC-PDCOORD-294] finds pdmux's own notice in the reader's language", async () => {
    const r = await rig();
    await r.note({ from: "pdmux", text: "Two claims overlap", textKo: "Avis de recouvrement" });
    const rows = (await r.service.sessions(pat, [], { q: "recouvrement", locale: "ko" })).sessions;
    expect(rows).toMatchObject([{ found: { text: "Avis de recouvrement" } }]);
    expect((await r.service.sessions(pat, [], { q: "recouvrement", locale: "en" })).sessions).toEqual([]);
  });
});

describe("[TC-PDCOORD-295] show", () => {
  it("[TC-PDCOORD-295] filters all, new, AI and notes, with waiting counted as new", async () => {
    const r = await rig();
    await r.note({ text: "note" });
    await r.service.see(pat, [], { hostId: HOST_A, backend: "tmux", sessionKey: "$3" }, new Date(r.h.clock.now));
    r.h.clock.now += 1000;
    const chat = await r.chat({ key: "$4", created: 101, name: "Reports" });
    await r.message(chat, "assistant", "answer");
    await r.h.report(HOST_B, [agentSession("$5", 200, "deploy", { id: "q", kind: "approval" })]);
    await r.chat({ host: HOST_B, key: "$5", created: 200, name: "deploy" });
    const show = async (value: "all" | "new" | "ai" | "notes") => names((await r.service.sessions(pat, [], { show: value })).sessions);
    expect(await show("all")).toEqual(["deploy", "Reports", "billing"]);
    expect(await show("new")).toEqual(["deploy", "Reports"]);
    expect(await show("ai")).toEqual(["deploy", "Reports"]);
    expect(await show("notes")).toEqual(["billing"]);
    const [waiting] = (await r.service.sessions(pat)).sessions;
    expect(waiting).toMatchObject({ waiting: { kind: "approval", id: "q" }, last: null, notes: 0, answers: 0 });
  });

  it("[TC-PDCOORD-295] one row a session, its sent notes and every chat in it", async () => {
    const r = await rig();
    await r.note({ host: HOST_B, key: "$5", name: "deploy", from: { host: HOST_A, key: "$3", name: "billing" }, text: "sent by billing" });
    r.h.clock.now += 1;
    const first = await r.chat({ created: 100, disconnected: true });
    r.h.clock.now += 1;
    const second = await r.chat({ created: 100 });
    await r.message(first, "assistant", "earlier chat");
    const rows = (await r.service.sessions(pat)).sessions;
    expect(rows.map((row) => [row.name, row.notes, row.answers])).toEqual([["billing", 0, 1], ["deploy", 1, 0]]);
    const billing = rows[0]!;
    expect(billing.conversations.map((chat) => chat.id)).toEqual([second, first]);
    expect(billing.last).toMatchObject({ kind: "answer", text: "earlier chat" });
  });
});

describe("[TC-PDCOORD-298] pages", () => {
  const MANY = 95;

  async function many(): Promise<Rig> {
    const r = await rig();
    await r.h.report(HOST_A, Array.from({ length: MANY }, (_, index) => agentSession(`$${index + 10}`, 1000 + index, `w${index}`)));
    for (let index = 0; index < MANY; index += 1) {
      r.h.clock.now += 10;
      await r.note({ key: `$${index + 10}`, name: `w${index}`, text: `note ${index}` });
    }
    return r;
  }

  it("[TC-PDCOORD-298] walks every row once, although messages arrive between the pages", async () => {
    const r = await many();
    const first = await r.service.sessions(pat);
    expect(first.sessions).toHaveLength(SESSIONS_PAGE);
    expect(first.sessions[0]!.name).toBe(`w${MANY - 1}`);
    // A row already read and a new session get messages between the pages.
    r.h.clock.now += 1000;
    await r.note({ key: `$${MANY + 9}`, name: `w${MANY - 1}`, text: "again" });
    await r.note({ host: HOST_B, key: "$5", name: "deploy", text: "brand new" });
    const second = await r.service.sessions(pat, [], { cursor: first.next! });
    const third = await r.service.sessions(pat, [], { cursor: second.next! });
    expect(third.next).toBeNull();
    const all = names([...first.sessions, ...second.sessions, ...third.sessions]);
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort()).toEqual(Array.from({ length: MANY }, (_, index) => `w${index}`).sort());
  });

  it("[TC-PDCOORD-298] puts every waiting row on the first page, and breaks a tie of time by the session", async () => {
    const r = await rig();
    const sessions = Array.from({ length: SESSIONS_PAGE + 3 }, (_, index) => agentSession(`$${index + 10}`, 1000 + index, `q${index}`, { id: `a${index}`, kind: "question" }));
    await r.h.report(HOST_A, [...sessions, agentSession("$200", 5000, "quiet")]);
    for (let index = 0; index < sessions.length; index += 1) await r.chat({ key: `$${index + 10}`, created: 1000 + index, name: `q${index}` });
    await r.note({ key: "$200", name: "quiet" });
    const first = await r.service.sessions(pat);
    expect(first.sessions).toHaveLength(SESSIONS_PAGE + 3);
    const second = await r.service.sessions(pat, [], { cursor: first.next! });
    expect(names(second.sessions)).toEqual(["quiet"]);
    expect(second.next).toBeNull();
    // Rows of one time are all walked.
    const tied = await rig();
    await tied.h.report(HOST_A, Array.from({ length: 50 }, (_, index) => agentSession(`$${index + 10}`, 1000 + index, `t${index}`)));
    for (let index = 0; index < 50; index += 1) await tied.note({ key: `$${index + 10}`, name: `t${index}` });
    const one = await tied.service.sessions(pat);
    const two = await tied.service.sessions(pat, [], { cursor: one.next! });
    expect(new Set(names([...one.sessions, ...two.sessions])).size).toBe(50);
    await expect(tied.service.sessions(pat, [], { cursor: "nonsense" })).rejects.toMatchObject({ code: "INVALID_CURSOR", statusCode: 400 });
  });
});
