import { cleanNoteText } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import type { HostView } from "#lib/dashboard/types.js";
import { at, note, sender, session as endOf } from "#lib/notes/testing.js";
import type { SessionNote } from "#lib/notes/types.js";
import type { ChatDraft } from "./chat-panel.svelte";
import { ComposerState } from "./composer-state.svelte";
import type { Known, Receiver, Tag } from "./tag-model";
import { TagBatch, type TagCalls } from "./tag-send.svelte";

const receiver = (sessionKey: string, chat?: string): Receiver => ({ hostId: "h1", backend: "tmux", sessionKey, name: `s${sessionKey}`, host: "build-01", ...(chat ? { ai: chat } : {}) });
const AI = receiver("$1", "c1");
const NOTE = receiver("$2");

/** The two routes as the server answers them: a request id is stored with its prompt once; a note has no such id. */
function server() {
  const prompts: { chat: string; text: string; requestId: string }[] = [];
  const notes: { key: string; text: string }[] = [];
  const tries: string[] = [];
  /** What the next call for a chat or session meets. `after`: stored, and the answer is lost. */
  const meets = new Map<string, "before" | "after" | ApiError>();
  /** Whether the notes of a session can be read. */
  let readable = true;
  let stamp = at(0);
  let more: string | null = null;
  const meet = (key: string, store: () => void): void => {
    tries.push(key);
    const what = meets.get(key);
    meets.delete(key);
    if (what instanceof ApiError) throw what;
    if (what !== "before") store();
    if (what) throw new TypeError("the connection went");
  };
  const calls: TagCalls = {
    send: async (chat, text, requestId) => {
      if (prompts.some((one) => one.requestId === requestId)) throw new ApiError("CONVERSATION_DUPLICATE", "again", 409);
      meet(chat, () => prompts.push({ chat, text, requestId }));
      return { dispatch: { id: "d1", status: "queued", code: null, sentAt: null }, outgoing: {} as never };
    },
    note: async (ref, text) => meet(ref.tmuxId!, () => notes.push({ key: ref.tmuxId!, text: cleanNoteText(text) })),
    noted: async (ref) => {
      if (!readable) throw new TypeError("no answer");
      const mine = { ...sender("person", "Me"), mine: true } as SessionNote["from"];
      const rows = notes.filter((one) => one.key === ref.tmuxId).map((one, index) => note(`n${index}`, mine, endOf("s"), { text: one.text, createdAt: stamp }) as SessionNote);
      return { notes: rows, next: more, asOf: at(0) };
    },
  };
  return { prompts, notes, tries, meets, calls, unreadable: () => void (readable = false), goesOn: () => void (more = "next"), readableAgain: () => void (readable = true), stamped: (minute: number) => void (stamp = at(minute)) };
}
const same = (one: Receiver): Receiver => one;
const states = (batch: TagBatch): string[] => batch.rows.map((row) => row.state);

describe("one text to several sessions", () => {
  it("[TC-PDCOORD-422] goes to the AI's chat or as a note, as written in that session's own chat", async () => {
    const api = server();
    const batch = new TagBatch("Deploy is paused", [AI, NOTE], [], api.calls);
    await batch.run();
    expect(states(batch)).toEqual(["sent", "sent"]);
    expect(api.prompts).toMatchObject([{ chat: "c1", text: "Deploy is paused" }]);
    expect(api.notes).toEqual([{ key: "$2", text: "Deploy is paused" }]);
  });

  it("[TC-PDCOORD-423] says each one's result, and sends again only where it did not go", async () => {
    const api = server();
    api.meets.set("$2", new ApiError("NOTE_RATE_LIMITED", "slow down", 429));
    const batch = new TagBatch("Hello", [AI, NOTE, receiver("$3")], [], api.calls);
    await batch.run();
    expect(states(batch)).toEqual(["sent", "failed", "sent"]);
    expect(batch.again).toBe(1);
    await batch.retry(same);
    expect(states(batch)).toEqual(["sent", "sent", "sent"]);
    expect(api.tries).toEqual(["c1", "$2", "$3", "$2"]);
  });

  it("[TC-PDCOORD-423] a press while it is on its way sends nothing more", async () => {
    const api = server();
    const batch = new TagBatch("Hello", [AI, NOTE], [], api.calls);
    await Promise.all([batch.run(), batch.run(), batch.retry(same)]);
    expect(api.tries).toEqual(["c1", "$2"]);
  });

  it.each(["before", "after"] as const)("[TC-PDCOORD-423] an answer lost %s the prompt was stored: again is once", async (when) => {
    const api = server();
    api.meets.set("c1", when);
    const batch = new TagBatch("Hello", [AI], [], api.calls);
    await batch.run();
    expect(states(batch)).toEqual(["lost"]);
    // ⚠ The same number also where that session would be written to otherwise by now.
    await batch.retry(() => NOTE);
    expect(states(batch)).toEqual(["sent"]);
    expect([api.prompts.length, api.notes.length]).toEqual([1, 0]);
  });

  it("[TC-PDCOORD-423] a note whose answer was lost is looked for before it is left again", async () => {
    const api = server();
    api.meets.set("$2", "after");
    api.unreadable();
    const batch = new TagBatch("Hello  \n", [NOTE], [], api.calls);
    await batch.run();
    expect(states(batch)).toEqual(["lost"]);
    // Nobody can say yet: nothing goes.
    await batch.retry(same);
    expect([states(batch), api.notes.length]).toEqual([["lost"], 1]);
    api.readableAgain();
    await batch.retry(same);
    expect([states(batch), api.notes.length]).toEqual([["sent"], 1]);
  });

  it("[TC-PDCOORD-423] a note the server never got is left again, also where the same words were left long before", async () => {
    const api = server();
    api.notes.push({ key: "$2", text: "Hello" });
    api.stamped(-30);
    api.meets.set("$2", "before");
    const batch = new TagBatch("Hello", [NOTE], [], api.calls);
    await batch.run();
    expect(states(batch)).toEqual(["lost"]);
    await batch.retry(same);
    expect([states(batch), api.notes.length]).toEqual([["sent"], 2]);
  });

  it("[TC-PDCOORD-423] [TC-PDCOORD-420] a lost note is not left to the next session with the tmux id, nor while nobody can say", async () => {
    const api = server();
    api.meets.set("$2", "before");
    const batch = new TagBatch("Hello", [NOTE], [], api.calls);
    await batch.run();
    await batch.retry(() => null);
    expect([states(batch), api.tries]).toEqual([["lost"], ["$2"]]);
    // It takes prompts by now. The note is still a note.
    await batch.retry(() => ({ ...NOTE, ai: "c2" }));
    expect([states(batch), api.tries]).toEqual([["sent"], ["$2", "$2"]]);
  });

  it("[TC-PDCOORD-423] more notes than one page holds came since: nobody can say, and nothing goes", async () => {
    const api = server();
    api.notes.push({ key: "$2", text: "another" });
    api.goesOn();
    api.meets.set("$2", "before");
    const batch = new TagBatch("Hello", [NOTE], [], api.calls);
    await batch.run();
    await batch.retry(same);
    expect([states(batch), api.tries]).toEqual([["lost"], ["$2"]]);
  });

  it.each(["RATE_LIMITED", "UNAUTHORIZED"])("[TC-PDCOORD-423] a refusal before the server looked for the number (%s) says nothing of the lost try", async (code) => {
    const api = server();
    api.meets.set("c1", "after");
    let early = false;
    const calls: TagCalls = { ...api.calls, send: async (...sent) => {
      if (early) throw new ApiError(code, "early", 429);
      return api.calls.send(...sent);
    } };
    const batch = new TagBatch("Hello", [AI], [], calls);
    await batch.run();
    early = true;
    await batch.retry(same);
    expect([states(batch), batch.movable]).toEqual([["lost"], false]);
    early = false;
    await batch.retry(same);
    expect([states(batch), api.prompts.length]).toEqual([["sent"], 1]);
  });

  it("[TC-PDCOORD-423] a refusal of the lost prompt itself is one: the server did not have it", async () => {
    const api = server();
    api.meets.set("c1", "before");
    const batch = new TagBatch("Hello", [AI], [], api.calls);
    await batch.run();
    api.meets.set("c1", new ApiError("CONVERSATION_QUEUE_FULL", "full", 409));
    await batch.retry(same);
    expect([states(batch), batch.movable]).toEqual([["failed"], true]);
  });

  it("[TC-PDCOORD-423] an older server's receipt: what was typed and is not known to have arrived never goes again", async () => {
    const answers = (dispatch: object): TagCalls => ({ ...server().calls, send: async () => ({ dispatch: dispatch as never }) });
    const refused = new TagBatch("Hello", [AI], [], answers({ id: "d1", status: "expired", code: null, sentAt: null }));
    await refused.run();
    expect([states(refused), refused.again]).toEqual([["failed"], 1]);
    const typed = new TagBatch("Hello", [AI], [], answers({ id: "d1", status: "refused", code: null, sentAt: at(0) }));
    await typed.run();
    expect([states(typed), typed.again, typed.failed]).toEqual([["unsure"], 0, 1]);
  });

  it("[TC-PDCOORD-423] the session that ended and the one that has its tmux id are two rows", async () => {
    const api = server();
    const batch = new TagBatch("Hello", [{ ...NOTE, born: 9 }], [{ ...NOTE, born: 1 }], api.calls);
    await batch.run();
    expect(states(batch)).toEqual(["sent", "gone"]);
    expect(new Set(batch.rows.map((row) => row.key)).size).toBe(2);
  });

  it("[TC-PDCOORD-423] a session that is gone is said, and is asked for again", async () => {
    const api = server();
    const gone = { hostId: "h1", backend: "tmux", sessionKey: "$7", name: "old", host: "build-01" } as const;
    const batch = new TagBatch("Hello", [AI], [gone], api.calls);
    await batch.run();
    expect(batch.rows.map((row) => [row.to.name, row.state])).toEqual([["s$1", "sent"], ["old", "gone"]]);
    await batch.retry(() => null);
    expect(states(batch)).toEqual(["sent", "gone"]);
    await batch.retry(() => receiver("$7"));
    expect(states(batch)).toEqual(["sent", "sent"]);
  });
});

describe("the box with tags", () => {
  const host = { id: "h1", label: "build-01", sessions: [{ name: "one", backend: "tmux", tmuxId: "$1" }, { name: "two", backend: "tmux", tmuxId: "$2" }] } as unknown as HostView;
  const known: Known = { hosts: [host], chats: [], muted: () => false };
  const two: Tag = { kind: "session", hostId: "h1", backend: "tmux", sessionKey: "$2", name: "two", host: "build-01" };
  function open() {
    const api = server();
    const drafts = new Map<string, ChatDraft>();
    const own: string[] = [];
    const box = new ComposerState(drafts, "h1/tmux/$1", { note: async (ref: { tmuxId?: string }) => void own.push(ref.tmuxId!) } as never, api.calls);
    return { api, drafts, own, box };
  }

  it("[TC-PDCOORD-420] sends to the tagged session alone, and the box is empty", async () => {
    const { api, box, own } = open();
    box.write("Hi two", "note");
    box.tag(two);
    box.tag(two);
    expect(box.tags).toHaveLength(1);
    await box.sendTagged(async () => known);
    await box.batches[0]!.run();
    expect([api.notes, own]).toEqual([[{ key: "$2", text: "Hi two" }], []]);
    expect([box.text, box.tags]).toEqual(["", []]);
  });

  it("[TC-PDCOORD-421] asks who receives as it is sent", async () => {
    const { api, box } = open();
    box.write("All", "note");
    box.tag({ kind: "host", hostId: "h1", host: "build-01" });
    const grown = { ...host, sessions: [...host.sessions, { name: "three", backend: "tmux", tmuxId: "$3" }] } as unknown as HostView;
    await box.sendTagged(async () => ({ ...known, hosts: [grown] }));
    await box.batches[0]!.run();
    expect(api.notes.map((one) => one.key)).toEqual(["$1", "$2", "$3"]);
  });

  it("[TC-PDCOORD-423] two presses are one send, and where nobody can say who receives nothing goes", async () => {
    const { api, box } = open();
    box.write("Hi", "note");
    box.tag(two);
    await box.sendTagged(async () => Promise.reject(new TypeError("no answer")));
    expect([box.tagProblem, box.text, box.tags.length, box.busy, api.tries]).toEqual(["unread", "Hi", 1, null, []]);
    await box.sendTagged(async () => ({ ...known, hosts: [] }));
    expect([box.tagProblem, box.text, api.tries]).toEqual(["nobody", "Hi", []]);
    await Promise.all([box.sendTagged(async () => known), box.sendTagged(async () => known)]);
    await box.batches[0]!.run();
    expect([box.batches.length, api.notes.length]).toEqual([1, 1]);
  });

  it("[TC-PDCOORD-421] [TC-PDCOORD-423] a host where nobody receives by then is said, and can be written to again", async () => {
    const { box } = open();
    const lab: Tag = { kind: "host", hostId: "h2", host: "lab" };
    box.write("Hi", "note");
    box.tag(two);
    box.tag(lab);
    await box.sendTagged(async () => known);
    const batch = box.batches[0]!;
    await batch.run();
    expect([states(batch), batch.empty, batch.failed, batch.again]).toEqual([["sent"], [lab], 1, 0]);
    box.rewrite(batch);
    expect([box.text, box.tags]).toEqual(["Hi", [lab]]);
  });

  it("[TC-PDCOORD-423] a session that ends while the receivers are read takes its words along, and nothing goes", async () => {
    const { api, box } = open();
    box.write("Hi", "note");
    box.tag(two);
    await box.sendTagged(async () => {
      box.forget();
      return known;
    });
    expect([api.tries, box.batches, box.left, box.busy]).toEqual([[], [], "Hi", null]);
  });

  it("[TC-PDCOORD-423] sending again goes nowhere while nobody can say who receives", async () => {
    const { api, box } = open();
    api.meets.set("$2", new ApiError("NOTE_RATE_LIMITED", "slow", 429));
    box.write("Hi", "note");
    box.tag(two);
    await box.sendTagged(async () => known);
    await box.batches[0]!.run();
    await box.retryTagged(box.batches[0]!, async () => Promise.reject(new TypeError("no answer")));
    expect([api.tries, box.tagProblem, box.busy, states(box.batches[0]!)]).toEqual([["$2"], "unread", null, ["failed"]]);
  });

  it("[TC-PDCOORD-421] a text that a note cannot hold goes to nobody, though an AI could take it", async () => {
    const { api, box } = open();
    box.write("x".repeat(1001), "note");
    box.tag({ kind: "host", hostId: "h1", host: "build-01" });
    await box.sendTagged(async () => ({ ...known, chats: [{ id: "c1", hostId: "h1", backend: "tmux", sessionKey: "$1", connected: true } as never] }));
    expect([api.tries, box.batches.length, box.text.length]).toEqual([[], 0, 1001]);
  });

  it("[TC-PDCOORD-423] words that did not go can be written again, for those alone that did not get them", async () => {
    const { api, box } = open();
    api.meets.set("$2", new ApiError("NOTE_TARGET_OFF", "off", 409));
    box.write("Hi", "note");
    box.tag({ kind: "host", hostId: "h1", host: "build-01" });
    await box.sendTagged(async () => known);
    await box.batches[0]!.run();
    box.rewrite(box.batches[0]!);
    expect([box.text, box.batches.length]).toEqual(["Hi", 0]);
    expect(box.tags).toMatchObject([{ kind: "session", sessionKey: "$2" }]);
  });

  it("[TC-PDCOORD-423] results with a failure stay as the next one is sent, the others go", async () => {
    const { api, box } = open();
    const send = async (text: string) => {
      box.write(text, "note");
      box.tag(two);
      await box.sendTagged(async () => known);
      await box.batches.at(-1)!.run();
    };
    await send("one");
    api.meets.set("$2", new ApiError("NOTE_TARGET_OFF", "off", 409));
    await send("two");
    await send("three");
    expect(box.batches.map((batch) => batch.text)).toEqual(["two", "three"]);
  });

  it("[TC-PDCOORD-420] tags are the draft's: there on the way back, and gone with the session", () => {
    const { drafts, box } = open();
    box.tag(two);
    expect(new ComposerState(drafts, "h1/tmux/$1").tags).toEqual([two]);
    box.forget();
    expect([box.tags, drafts.size]).toEqual([[], 0]);
    box.back();
    expect(box.tags).toEqual([two]);
    box.untag(two);
    expect([box.tags, drafts.size]).toEqual([[], 0]);
  });
});
