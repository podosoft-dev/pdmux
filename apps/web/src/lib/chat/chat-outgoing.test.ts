import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import english from "#lib/i18n/catalogs/app/en.json" with { type: "json" };
import korean from "#lib/i18n/catalogs/app/ko.json" with { type: "json" };
import type { History } from "#lib/conversations/api.js";
import type { Dispatch, Message, Outgoing, Summary } from "#lib/conversations/model.js";
import type { HostView } from "#lib/dashboard/types.js";
import { ChatThread, type ChatThreadApi } from "./chat-thread.svelte";
import { aiHold, isTyped, stateNow, waitsFor } from "./composer-model";
import { ComposerState, type ComposerCalls } from "./composer-state.svelte";
import { failureSentence } from "./outgoing-reason";
import { fakeFeed, TARGET } from "./testing";

const at = (minute: number): string => new Date(Date.UTC(2026, 11, 26, 1, minute)).toISOString();
const LONG = `${"x".repeat(200)}🚀\nsecond line\n\nfourth 🙂`;

const chat: Summary = {
  id: "c1", hostId: "h1", hostLabel: "build-01", backend: "tmux", sessionKey: "$1", name: "issues", provider: "claude",
  connected: true, state: "busy", createdAt: at(0), updatedAt: at(0), takesPrompts: true,
};
const one = (id: string, text = id, over: Partial<Outgoing> = {}): Outgoing => ({ id, text, createdAt: at(1), state: "waiting", code: null, until: null, mine: true, ...over });
const said = (id: string, text: string): Message => ({ id, role: "user", text, createdAt: at(2) });

/** The server's side of one chat: what waits, what the record has, and reads that can be held back with what they saw. */
function server() {
  const state = { outgoing: [] as Outgoing[], messages: [{ id: "m0", role: "assistant", text: "ready", createdAt: at(0) }] as Message[] };
  let gate: Promise<void> | null = null;
  const api: ChatThreadApi = {
    notes: async () => ({ notes: [], next: null, retentionDays: 30, asOf: at(59), endedAt: null }),
    session: async () => ({ session: { conversations: [chat] } as never }),
    history: async () => {
      const page: History = { conversation: chat, messages: structuredClone(state.messages), next: null, outgoing: structuredClone(state.outgoing) };
      const wait = gate;
      gate = null;
      await wait;
      return page;
    },
  };
  /** The next read answers only once this is called, with what was there as it was asked. */
  const hold = (): (() => void) => {
    let free = (): void => undefined;
    gate = new Promise((done) => (free = done));
    return () => free();
  };
  let ids = 0;
  const calls: Array<[string, ...string[]]> = [];
  const requests: string[] = [];
  let failure: unknown = null;
  /** Where the next sends lose the connection: before the server has them, or before its answer is here. */
  let lost: "before" | "after" | null = null;
  /** Whether the removals reach the server and lose their answer. */
  let removalLost = false;
  const composer: ComposerCalls = {
    send: async (id, text, requestId) => {
      calls.push(["send", id, text]);
      // As the server: a request is taken once.
      if (requests.includes(requestId)) throw new ApiError("CONVERSATION_DUPLICATE", "again", 409);
      requests.push(requestId);
      const stored = one(`o${(ids += 1)}`, text, { requestId });
      if (lost !== "before") state.outgoing.push(stored);
      if (lost) throw new TypeError("the connection went");
      return { dispatch: { id: "d1", status: "queued", code: null, sentAt: null } as Dispatch, outgoing: structuredClone(stored) };
    },
    remove: async (id, outgoingId, expect) => {
      calls.push(["remove", id, outgoingId]);
      if (failure) throw failure;
      const row = state.outgoing.find((each) => each.id === outgoingId);
      if (!row) throw new ApiError("OUTGOING_NOT_FOUND", "gone", 404);
      if (expect && row.state !== expect) throw new ApiError("OUTGOING_CHANGED", "not waiting", 409);
      state.outgoing = state.outgoing.filter((each) => each !== row);
      if (removalLost) throw new TypeError("the connection went");
    },
    answer: async () => ({ dispatch: {} as Dispatch }),
    note: async () => undefined,
  };
  const drafts = new Map();
  const box = new ComposerState(drafts, "h1/tmux/$1", composer);
  const thread = new ChatThread(TARGET, api, box.ledger);
  const refuse = (status: number): void => void (failure = new ApiError("REFUSED", "refused", status));
  const send = async (text: string): Promise<void> => {
    box.write(text, "ai");
    await box.sendAi("c1", undefined);
  };
  const lose = (where: "before" | "after" | null): void => void (lost = where);
  const loseRemoval = (now: boolean): void => void (removalLost = now);
  return { state, api, box, thread, hold, calls, refuse, lose, loseRemoval, requests, send, drafts };
}

const rows = (thread: ChatThread): string[] => thread.outgoing.map((row) => `${row.id}:${row.state}`);
const times = (thread: ChatThread, text: string): number =>
  thread.outgoing.filter((row) => row.text === text).length + thread.items.filter((item) => item.kind === "message" && item.message.text === text).length;

describe("prompts on their way", () => {
  it("[TC-PDCOORD-350] a prompt sent to a working AI waits, is delivered and becomes the record's", async () => {
    const it_ = server();
    await it_.thread.refresh();
    await it_.send(LONG);
    expect([it_.box.text, it_.box.outcome, it_.box.busy, it_.box.delivered]).toEqual(["", null, null, 1]);
    expect(rows(it_.thread)).toEqual(["o1:waiting"]);
    // The next one can be written at once.
    await it_.send("two");
    await it_.send("three");
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual(["o1:waiting", "o2:waiting", "o3:waiting"]);
    expect(it_.thread.outgoing[0]!.text).toBe(LONG);
    // Nothing of it is in the timeline or counts as drawn.
    expect([it_.thread.items.length, it_.thread.drawn]).toEqual([1, { answersAt: at(0) }]);

    it_.state.outgoing[0]!.state = "delivered";
    await it_.thread.refresh();
    expect(rows(it_.thread)[0]).toBe("o1:delivered");
    it_.state.outgoing.shift();
    it_.state.messages.push(said("m1", LONG));
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual(["o2:waiting", "o3:waiting"]);
    expect(times(it_.thread, LONG)).toBe(1);
  });

  it("[TC-PDCOORD-350] withdraws one, and removes one that failed or that nobody can vouch for", async () => {
    const it_ = server();
    it_.state.outgoing = [one("w"), one("f", "f", { state: "failed", code: "QUEUE_EXPIRED" }), one("u", "u", { state: "uncertain" })];
    await it_.thread.refresh();
    const row = (id: string) => it_.thread.outgoing.find((each) => each.id === id)!;
    await it_.box.withdraw(row("w"));
    expect([it_.box.text, it_.box.to]).toEqual(["w", "ai"]);
    await it_.box.discard(row("f"));
    await it_.box.discard(row("u"));
    expect(rows(it_.thread)).toEqual([]);
    expect(it_.calls).toEqual([["remove", "c1", "w"], ["remove", "c1", "f"], ["remove", "c1", "u"]]);
  });

  it("[TC-PDCOORD-351] a read asked before the send's answer does not take the prompt away", async () => {
    const it_ = server();
    await it_.thread.refresh();
    const free = it_.hold();
    const late = it_.thread.refresh();
    // The read has been asked and holds what was there then.
    await new Promise((done) => setTimeout(done, 0));
    await it_.send("on its way");
    expect(rows(it_.thread)).toEqual(["o1:waiting"]);
    free();
    await late;
    expect(rows(it_.thread)).toEqual(["o1:waiting"]);
    // Asked after the answer: the server's list rules, and this one is gone from it.
    it_.state.outgoing = [];
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual([]);
  });

  it("[TC-PDCOORD-351] a read asked before a withdrawal does not bring the prompt back", async () => {
    const it_ = server();
    it_.state.outgoing = [one("w")];
    await it_.thread.refresh();
    const free = it_.hold();
    const late = it_.thread.refresh();
    await new Promise((done) => setTimeout(done, 0));
    await it_.box.withdraw(it_.thread.outgoing[0]!);
    expect(rows(it_.thread)).toEqual([]);
    free();
    await late;
    expect(rows(it_.thread)).toEqual([]);
  });

  it("[TC-PDCOORD-351] an answer that comes after a list had the prompt does not put a delivered one back", async () => {
    const it_ = server();
    await it_.thread.refresh();
    it_.state.outgoing = [one("o1", "quick")];
    await it_.thread.refresh();
    it_.state.outgoing = [];
    it_.state.messages.push(said("m1", "quick"));
    await it_.thread.refresh();
    it_.box.ledger.add("c1", one("o1", "quick"));
    expect([rows(it_.thread), times(it_.thread, "quick")]).toEqual([[], 1]);
  });

  it("[TC-PDCOORD-351] the same words twice stay two, and each leaves in the step its message comes", async () => {
    const it_ = server();
    await it_.thread.refresh();
    await it_.send("again");
    await it_.send("again");
    await it_.thread.refresh();
    expect(times(it_.thread, "again")).toBe(2);
    it_.state.outgoing.shift();
    it_.state.messages.push(said("m1", "again"));
    const free = it_.hold();
    const read = it_.thread.refresh();
    await new Promise((done) => setTimeout(done, 0));
    // Nothing of the read shows before all of it does.
    expect(rows(it_.thread)).toEqual(["o1:waiting", "o2:waiting"]);
    free();
    await read;
    expect([rows(it_.thread), times(it_.thread, "again")]).toEqual([["o2:waiting"], 2]);
  });

  it("[TC-PDCOORD-352] a withdrawn prompt returns to an empty box and never over other words", async () => {
    const it_ = server();
    it_.state.outgoing = [one("a", LONG)];
    await it_.thread.refresh();
    it_.box.write("half written", "note");
    await it_.box.withdraw(it_.thread.outgoing[0]!);
    expect([it_.box.text, it_.box.to]).toEqual(["half written", "note"]);
    await it_.thread.refresh();
    // Kept in the thread to be copied, or written again once the box is empty.
    expect(rows(it_.thread)).toEqual(["withdrawn:a:withdrawn"]);
    const kept = it_.thread.outgoing[0]!;
    expect(kept.text).toBe(LONG);
    await it_.box.reuse(kept);
    expect(it_.box.text).toBe("half written");
    it_.box.write("", "note");
    await it_.box.reuse(kept);
    expect([it_.box.text, it_.box.to, rows(it_.thread)]).toEqual([LONG, "ai", []]);
    expect(it_.drafts.get("h1/tmux/$1")).toEqual({ text: LONG, to: "ai" });
  });

  it("[TC-PDCOORD-352] a failed one stays until the person removes it or moves its words to the box", async () => {
    const it_ = server();
    it_.state.outgoing = [one("f", "lost", { state: "failed" }), one("g", "other", { state: "failed" })];
    await it_.thread.refresh();
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual(["f:failed", "g:failed"]);
    await it_.box.reuse(it_.thread.outgoing[0]!);
    expect([it_.box.text, rows(it_.thread), it_.calls]).toEqual(["lost", ["g:failed"], [["remove", "c1", "f"]]]);
    // The box is taken now.
    await it_.box.reuse(it_.thread.outgoing[0]!);
    expect([it_.box.text, rows(it_.thread)]).toEqual(["lost", ["g:failed"]]);
    await it_.box.discard(it_.thread.outgoing[0]!);
    expect(rows(it_.thread)).toEqual([]);
  });

  it("[TC-PDCOORD-352] removing the words kept of a withdrawn one asks the server nothing", async () => {
    const it_ = server();
    it_.state.outgoing = [one("w")];
    await it_.thread.refresh();
    it_.box.write("half written", "note");
    await it_.box.withdraw(it_.thread.outgoing[0]!);
    await it_.box.discard(it_.thread.outgoing[0]!);
    expect([rows(it_.thread), it_.calls, it_.box.text]).toEqual([[], [["remove", "c1", "w"]], "half written"]);
  });

  it("[TC-PDCOORD-352] a failed one that could not be removed stays, with its words in the box all the same", async () => {
    const it_ = server();
    it_.state.outgoing = [one("f", "lost", { state: "failed" })];
    await it_.thread.refresh();
    it_.refuse(500);
    await it_.box.reuse(it_.thread.outgoing[0]!);
    expect([it_.box.text, rows(it_.thread), it_.box.problems.get("f")]).toEqual(["lost", ["f:failed"], "remove"]);
  });

  it("[TC-PDCOORD-350] another person's prompt shows on its way and no longer once it did not go", async () => {
    const it_ = server();
    it_.state.outgoing = (["waiting", "delivered", "failed", "uncertain"] as const).map((state) => one(state, state, { state, mine: false }));
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual(["waiting:waiting", "delivered:delivered"]);
  });

  it("[TC-PDCOORD-355] a prompt whose answer was lost is found by its request, and its words leave the box", async () => {
    const it_ = server();
    // The same words, sent by another request: not the one that was lost.
    it_.state.outgoing = [one("older", "go on", { requestId: "another" })];
    await it_.thread.refresh();
    it_.lose("after");
    it_.box.write("go on", "ai");
    await it_.box.sendAi("c1", undefined);
    it_.box.found(it_.thread.outgoing);
    expect([it_.box.uncertain, it_.box.text]).toEqual([true, "go on"]);
    await it_.thread.refresh();
    it_.box.found(it_.thread.outgoing);
    expect([it_.box.outcome, it_.box.text, rows(it_.thread), it_.calls.length]).toEqual([null, "", ["older:waiting", "o1:waiting"], 1]);
  });

  it("[TC-PDCOORD-355] saying that the terminal was checked does not lead to a second send", async () => {
    const it_ = server();
    await it_.thread.refresh();
    it_.lose("after");
    it_.box.write("deploy it", "ai");
    await it_.box.sendAi("c1", undefined, true);
    it_.box.reviewed();
    // Found only now: one that waits is in no terminal to be seen there.
    await it_.thread.refresh();
    it_.box.found(it_.thread.outgoing);
    expect([it_.box.text, rows(it_.thread), it_.requests.length]).toEqual(["", ["o1:waiting"], 1]);
  });

  it("[TC-PDCOORD-355] the same words again are the same request, which the server takes once; after that a new one", async () => {
    const it_ = server();
    await it_.thread.refresh();
    it_.lose("after");
    it_.box.write("deploy it", "ai");
    await it_.box.sendAi("c1", undefined, true);
    it_.box.reviewed();
    it_.lose(null);
    await it_.box.sendAi("c1", undefined, true);
    expect([it_.box.outcome?.result, it_.box.text, it_.state.outgoing.length]).toEqual(["duplicate", "deploy it", 1]);
    // It went to the record before it was ever listed: nothing finds it, and the person decides.
    it_.state.outgoing = [];
    await it_.thread.refresh();
    it_.box.found(it_.thread.outgoing);
    expect(it_.box.text).toBe("deploy it");
    await it_.box.sendAi("c1", undefined, true);
    expect([it_.box.text, it_.requests.length]).toEqual(["", 2]);
  });

  it("[TC-PDCOORD-355] the same words are the same request also when the AI takes no prompts any more", async () => {
    const it_ = server();
    await it_.thread.refresh();
    it_.lose("after");
    it_.box.write("deploy it", "ai");
    await it_.box.sendAi("c1", undefined, true);
    it_.box.reviewed();
    it_.lose(null);
    await it_.box.sendAi("c1", undefined, false);
    expect([it_.box.outcome?.result, it_.requests.length, it_.state.outgoing.length]).toEqual(["duplicate", 1, 1]);
  });

  it("[TC-PDCOORD-355] other words, another chat and an AI the server holds nothing for are new requests", async () => {
    const it_ = server();
    await it_.thread.refresh();
    const lose = async (): Promise<void> => {
      it_.lose("before");
      it_.box.write("deploy it", "ai");
      await it_.box.sendAi("c1", undefined, true);
      it_.box.reviewed();
      it_.lose(null);
    };
    await lose();
    it_.box.write("deploy it now", "ai");
    await it_.box.sendAi("c1", undefined, true);
    await lose();
    await it_.box.sendAi("c2", undefined, true);
    // Typed into the terminal, that one is over for the server whatever became of it.
    it_.lose("before");
    it_.box.write("deploy it", "ai");
    await it_.box.sendAi("c1", undefined);
    it_.box.reviewed();
    it_.lose(null);
    await it_.box.sendAi("c1", undefined, true);
    expect([new Set(it_.requests).size, it_.requests.length, it_.box.outcome]).toEqual([6, 6, null]);
  });

  it("[TC-PDCOORD-355] a session that ended and is there again still finds what it sent", async () => {
    const it_ = server();
    await it_.thread.refresh();
    it_.lose("after");
    it_.box.write("deploy it", "ai");
    await it_.box.sendAi("c1", undefined, true);
    it_.box.forget();
    it_.box.back();
    expect([it_.box.text, it_.box.uncertain]).toEqual(["deploy it", true]);
    await it_.thread.refresh();
    it_.box.found(it_.thread.outgoing);
    expect([it_.box.text, it_.box.uncertain]).toEqual(["", false]);
  });

  it("[TC-PDCOORD-355] one the server never had stays uncertain, and words written since stay in the box", async () => {
    const it_ = server();
    await it_.thread.refresh();
    it_.lose("before");
    it_.box.write("go on", "ai");
    await it_.box.sendAi("c1", undefined);
    await it_.thread.refresh();
    it_.box.found(it_.thread.outgoing);
    expect([it_.box.uncertain, it_.box.text]).toEqual([true, "go on"]);
    it_.box.reviewed();
    it_.lose("after");
    await it_.box.sendAi("c1", undefined);
    it_.box.write("go on, and more", "ai");
    await it_.thread.refresh();
    it_.box.found(it_.thread.outgoing);
    expect([it_.box.uncertain, it_.box.text]).toEqual([false, "go on, and more"]);
  });

  it.each([
    [409, "tooLate", 1],
    [404, undefined, 1],
    [500, "withdraw", 1],
  ] as const)("[TC-PDCOORD-352] a withdrawal refused with %i keeps the row", async (status, problem, reread) => {
    const it_ = server();
    it_.state.outgoing = [one("w")];
    await it_.thread.refresh();
    it_.refuse(status);
    await it_.box.withdraw(it_.thread.outgoing[0]!);
    expect([rows(it_.thread), it_.box.text, it_.box.problems.get("w"), it_.box.ended, it_.box.removing.size]).toEqual([["w:waiting"], "", problem, reread, 0]);
  });

  it("[TC-PDCOORD-352] a withdrawal whose answer is lost keeps the words, and nothing offers to send them again", async () => {
    for (const again of [false, true]) {
      const it_ = server();
      it_.state.outgoing = [one("w", LONG)];
      await it_.thread.refresh();
      it_.loseRemoval(true);
      await it_.box.withdraw(it_.thread.outgoing[0]!);
      expect([rows(it_.thread), it_.box.problems.get("w")]).toEqual([["w:waiting"], "withdraw"]);
      // Pressed again before a read, as the words under it say.
      if (again) await it_.box.withdraw(it_.thread.outgoing[0]!);
      await it_.thread.refresh();
      const kept = it_.thread.outgoing[0]!;
      expect([rows(it_.thread), kept.text, it_.box.text]).toEqual([["uncertain:w:uncertain"], LONG, ""]);
      const asked = it_.calls.length;
      await it_.box.discard(kept);
      expect([rows(it_.thread), it_.calls.length]).toEqual([[], asked]);
    }
  });

  it("[TC-PDCOORD-352] the words that are kept stay in their place among the others", async () => {
    const it_ = server();
    it_.state.outgoing = ["a", "b", "c"].map((id, minute) => one(id, id, { createdAt: at(minute) }));
    await it_.thread.refresh();
    it_.loseRemoval(true);
    await it_.box.withdraw(it_.thread.outgoing[1]!);
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual(["a:waiting", "uncertain:b:uncertain", "c:waiting"]);
    it_.loseRemoval(false);
    it_.box.write("words of their own", "ai");
    await it_.box.withdraw(it_.thread.outgoing[0]!);
    expect(rows(it_.thread)).toEqual(["withdrawn:a:withdrawn", "uncertain:b:uncertain", "c:waiting"]);
  });

  it("[TC-PDCOORD-352] a withdrawal that never reached the server leaves the row as it was", async () => {
    const it_ = server();
    it_.state.outgoing = [one("w")];
    await it_.thread.refresh();
    it_.refuse(502);
    await it_.box.withdraw(it_.thread.outgoing[0]!);
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual(["w:waiting"]);
    // Delivered and recorded later: that is no lost withdrawal.
    it_.state.outgoing = [];
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual([]);
  });

  it("[TC-PDCOORD-352] a withdrawal that the server refused says nothing about the words once they are in the record", async () => {
    const it_ = server();
    it_.state.outgoing = [one("w")];
    await it_.thread.refresh();
    it_.refuse(409);
    await it_.box.withdraw(it_.thread.outgoing[0]!);
    it_.state.outgoing = [];
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual([]);
  });

  it("[TC-PDCOORD-352] a read that began before the lost withdrawal decides nothing about it", async () => {
    const it_ = server();
    it_.state.outgoing = [one("w", LONG)];
    await it_.thread.refresh();
    const [row] = it_.thread.outgoing;
    const history = it_.api.history;
    const before = await history("c1");
    let answer = (): void => undefined;
    let asked = (): void => undefined;
    const begun = new Promise<void>((done) => (asked = done));
    it_.api.history = () => new Promise((done) => ((answer = () => done(before)), asked()));
    const slow = it_.thread.refresh();
    await begun;
    it_.loseRemoval(true);
    await it_.box.withdraw(row!);
    // It still has the row, as it was asked for before the withdrawal.
    answer();
    await slow;
    it_.api.history = history;
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual(["uncertain:w:uncertain"]);
  });

  it.each(["delivered", "uncertain", "failed"] as const)("[TC-PDCOORD-352] one that became %s meanwhile is not withdrawn", async (state) => {
    const it_ = server();
    it_.state.outgoing = [one("w", "delete the branch")];
    await it_.thread.refresh();
    it_.state.outgoing[0]!.state = state;
    await it_.box.withdraw(it_.thread.outgoing[0]!);
    await it_.thread.refresh();
    expect([it_.box.text, rows(it_.thread), it_.box.problems.get("w")]).toEqual(["", [`w:${state}`], "tooLate"]);
  });

  it("[TC-PDCOORD-352] one withdrawal at a time, also with the panel closed and opened again", async () => {
    const it_ = server();
    it_.state.outgoing = [one("w")];
    await it_.thread.refresh();
    const row = it_.thread.outgoing[0]!;
    const first = it_.box.withdraw(row);
    const again = new ChatThread(TARGET, it_.api, it_.box.ledger);
    const second = it_.box.withdraw(row);
    await Promise.all([first, second]);
    await again.refresh();
    expect([it_.calls.length, rows(again), it_.box.text]).toEqual([1, [], "w"]);
  });

  it("[TC-PDCOORD-352] a session that ended takes nothing back into its box", async () => {
    const it_ = server();
    it_.state.outgoing = [one("w")];
    await it_.thread.refresh();
    const going = it_.box.withdraw(it_.thread.outgoing[0]!);
    it_.box.forget();
    await going;
    expect([it_.box.text, it_.drafts.size, rows(it_.thread)]).toEqual(["", 0, ["withdrawn:w:withdrawn"]]);
  });

  it("[TC-PDCOORD-352] what did not go in a chat that was replaced shows as the chat is opened, before the newer one's", async () => {
    const it_ = server();
    const old: Summary = { ...chat, connected: false, state: "ended", undelivered: 1 };
    const now: Summary = { ...chat, id: "c2", createdAt: at(30) };
    const older: Summary = { ...old, id: "c0", createdAt: at(-30), undelivered: 0 };
    const said = one("f", "then update the docs", { state: "failed", code: "CONVERSATION_INACTIVE" });
    const read: string[] = [];
    const kept: Record<string, Outgoing[]> = { c1: [said], c2: [one("n", "next")], c0: [] };
    it_.api.session = async () => ({ session: { conversations: [now, old, older] } as never });
    it_.api.history = async (id) => {
      read.push(id);
      const conversation = [now, old, older].find((each) => each.id === id)!;
      return { conversation, messages: [{ id: `m-${id}`, role: "assistant", text: id, createdAt: conversation.createdAt }], next: null, outgoing: kept[id]! };
    };
    await it_.thread.refresh();
    expect([rows(it_.thread), it_.thread.outgoing.map((row) => row.chatId), read.includes("c0")]).toEqual([["f:failed", "n:waiting"], ["c1", "c2"], false]);
    // The server cleared it: the count says so, and nothing else of that chat changed.
    kept.c1 = [];
    old.undelivered = undefined;
    const { feed, fire } = fakeFeed();
    const stop = it_.thread.listen(feed);
    // A notice about conversations alone: it reads only the chats that may have changed.
    fire("conversations");
    await new Promise((done) => setTimeout(done, 20));
    stop();
    expect(rows(it_.thread)).toEqual(["n:waiting"]);
  });

  it("[TC-PDCOORD-351] a chat longer than a page: its state goes on, and an older page changes nothing of it", async () => {
    const it_ = server();
    const page = (from: number): Message[] => Array.from({ length: 100 }, (_, index) => ({ id: `m${from + index}`, role: "assistant", text: `line ${from + index}`, createdAt: new Date(Date.UTC(2026, 11, 26, 0, 0, from + index)).toISOString() }));
    it_.state.outgoing = [one("w")];
    // As the server: every page says what is on its way; an older one is answered late and says what was.
    it_.api.history = async (_, before) => ({
      conversation: chat, messages: page(before ? 0 : 100), next: before ? null : "m100", outgoing: before ? [one("w"), one("gone")] : structuredClone(it_.state.outgoing),
    });
    await it_.thread.refresh();
    expect([it_.thread.items.length, rows(it_.thread)]).toEqual([100, ["w:waiting"]]);
    it_.state.outgoing[0]!.state = "delivered";
    await it_.thread.refresh();
    expect(rows(it_.thread)).toEqual(["w:delivered"]);
    await it_.thread.older();
    expect([it_.thread.items.length, rows(it_.thread)]).toEqual([200, ["w:delivered"]]);
  });

  it("[TC-PDCOORD-352] a chat that is over is read while something of it is still on its way", async () => {
    const it_ = server();
    it_.state.outgoing = [one("w")];
    await it_.thread.refresh();
    const old = { ...chat, connected: false, state: "ended" };
    it_.api.session = async () => ({ session: { conversations: [{ ...chat, id: "c2", createdAt: at(30) }, old] } as never });
    const read: string[] = [];
    const history = it_.api.history;
    it_.api.history = async (id) => {
      read.push(id);
      return id === "c1" ? { ...(await history(id)), conversation: old } : { conversation: { ...chat, id }, messages: [], next: null };
    };
    const { feed, fire } = fakeFeed();
    const stop = it_.thread.listen(feed);
    await it_.thread.refresh();
    it_.state.outgoing[0]!.state = "failed";
    read.length = 0;
    // A notice about conversations alone: it reads only the chats that may have changed.
    fire("conversations");
    await new Promise((done) => setTimeout(done, 20));
    stop();
    expect([read.includes("c1"), rows(it_.thread)]).toEqual([true, ["w:failed"]]);
  });
});

describe("a chat whose prompts are typed, held by the server", () => {
  const host = (takesPrompts?: boolean) => ({ id: "h1", connected: true, sessions: [{ name: "issues", backend: "tmux", tmuxId: "$1", activity: { state: "busy", takesPrompts } }] }) as unknown as HostView;

  it.each([
    ["busy", "working", "working"],
    ["waiting", "asking", "asking"],
    // Only typing would go into the person's line.
    ["draft", null, "draft"],
    ["idle", null, null],
    ["offline", null, null],
  ])("[TC-PDCOORD-367] in %s the box is open, and what a prompt waits for is known", (state, own, typed) => {
    expect(aiHold({ reading: false, host: host(), ref: TARGET, chat: { ...chat, state } })).toBeNull();
    expect([waitsFor(state, false), waitsFor(state, true)]).toEqual([own, typed]);
  });

  it("[TC-PDCOORD-367] what the AI is at is the host's word, and the chat's where the host does not report the session", () => {
    const at = (activity: object | undefined) => ({ ...host(), sessions: [{ name: "issues", backend: "tmux", tmuxId: "$1", activity }] }) as unknown as HostView;
    const idle = { ...chat, state: "idle" };
    expect(stateNow(at({ state: "draft" }), TARGET, idle)).toBe("draft");
    expect(stateNow(at({ state: "busy", ask: { id: "a1" } }), TARGET, idle)).toBe("waiting");
    expect([stateNow(at(undefined), TARGET, idle), stateNow(undefined, TARGET, idle), stateNow(at({ state: "busy" }), TARGET, undefined)]).toEqual(["idle", "idle", undefined]);
  });

  it("[TC-PDCOORD-367] the host's report says whether it is typed, not the chat's own word that it can be held", () => {
    expect([host(true), host(false), host(), undefined].map((each) => isTyped(each, TARGET))).toEqual([false, true, true, true]);
  });
});

describe("the box without a way of the CLI's own", () => {
  const host = { id: "h1", connected: true, sessions: [] } as unknown as HostView;
  const hold = (over: Partial<Summary>) => aiHold({ reading: false, host, ref: TARGET, chat: { ...chat, ...over } });

  it.each([
    ["idle", null],
    ["busy", "working"],
    ["waiting", "asking"],
    ["draft", "typing"],
    ["offline", "checking"],
  ])("[TC-PDCOORD-353] holds %s as before", (state, expected) => {
    expect(hold({ state, takesPrompts: undefined })).toBe(expected);
    expect(hold({ state, takesPrompts: false })).toBe(expected);
    expect(hold({ state, takesPrompts: true })).toBeNull();
  });

  it("[TC-PDCOORD-353] what held a prompt for another reason still does", () => {
    const off = { ...host, sessions: [{ name: "issues", backend: "tmux", tmuxId: "$1", automation: { enabled: false, lease: null, pending: null } }] } as unknown as HostView;
    expect(aiHold({ reading: true, host, ref: TARGET, chat })).toBe("reading");
    expect(aiHold({ reading: false, host: { ...host, connected: false }, ref: TARGET, chat })).toBe("hostOffline");
    expect(aiHold({ reading: false, host: off, ref: TARGET, chat })).toBe("automationOff");
    expect(aiHold({ reading: false, host, ref: TARGET, chat: undefined })).toBe("noAi");
  });

  it("[TC-PDCOORD-353] an answer without a stored prompt is followed by its receipt, and an older server has no rows", async () => {
    const box = new ComposerState(new Map(), "k", { send: async () => ({ dispatch: { id: "d1", status: "done", code: null, sentAt: at(1) } as Dispatch }) } as never);
    box.write("now", "ai");
    await box.sendAi("c1", "m/c1/m0");
    expect([box.text, box.outcome]).toEqual(["", { result: "done", after: "m/c1/m0" }]);
    const it_ = server();
    const history = it_.api.history;
    it_.api.history = async (id) => ({ ...(await history(id)), outgoing: undefined });
    await it_.thread.refresh();
    expect(it_.thread.outgoing).toEqual([]);
  });
});

const LINE = "The program takes each line on its own. Send one line at a time.";
const LINE_KO = "프로그램이 줄마다 따로 받습니다. 한 줄씩 보내세요.";
const OFF = "The host's agent settings turn automated input off. Change them on the host and restart the agent.";
const OFF_KO = "호스트의 에이전트 설정에서 자동 입력이 꺼져 있습니다. 호스트에서 설정을 바꾸고 에이전트를 다시 시작하세요.";
const OLD = "The host's agent is too old to take this. Update it on the hosts screen.";
const OLD_KO = "호스트의 에이전트가 오래되어 받지 못합니다. 호스트 화면에서 업데이트하세요.";

describe("why a prompt did not go", () => {
  it.each([
    ["SEND_MULTILINE_UNMARKED", LINE, LINE_KO],
    ["DISPATCH_DISABLED", OFF, OFF_KO],
    ["HOST_DISPATCH_UNSUPPORTED", OLD, OLD_KO],
    ["DISPATCH_UNSUPPORTED", OLD, OLD_KO],
    ["SESSION_ENGINE_UPDATE_REQUIRED",
      "This session uses an older session engine that cannot take this. Use a new session, or type in the terminal.",
      "이 세션은 이전 세션 엔진을 써서 받지 못합니다. 새 세션을 쓰거나 터미널에서 직접 입력하세요."],
    ["SESSION_ENGINE_NOT_RUNNING",
      "No session engine is running on the host, so this session is most likely gone. Open a new one.",
      "호스트에 실행 중인 세션 엔진이 없어 이 세션은 끝났을 가능성이 큽니다. 세션을 새로 여세요."],
  ])("[TC-PDCOORD-381] %s says why and what to do, in both languages", (code, en, ko) => {
    expect([failureSentence(code, english as never), failureSentence(code, korean as never)]).toEqual([en, ko]);
  });

  it("[TC-PDCOORD-381] a code this page does not know has none", () => {
    expect([failureSentence("SOMETHING_NEW", english as never), failureSentence("toString", english as never)]).toEqual(["", ""]);
  });

  it("[TC-PDCOORD-381] a send that is refused at once keeps the code, and one whose answer is lost has none", async () => {
    const it_ = server();
    await it_.thread.refresh();
    const refused = new ComposerState(new Map(), "k", {
      send: async () => {
        throw new ApiError("DISPATCH_DISABLED", "no", 409);
      },
    } as unknown as ComposerCalls);
    refused.write("deploy it", "ai");
    await refused.sendAi("c1", undefined);
    expect([refused.outcome?.result, refused.outcome?.code, refused.text]).toEqual(["refused", "DISPATCH_DISABLED", "deploy it"]);
    it_.lose("before");
    await it_.send("deploy it");
    expect(it_.box.outcome).toEqual({ result: "uncertain", after: undefined });
  });

  it("[TC-PDCOORD-382] says where a message may have gone, and words the line between two conversations so that it always holds", () => {
    expect([english, korean].map((words) => [failureSentence("CONVERSATION_MOVED", words as never), words.chat.otherConversation])).toEqual([
      ["The session moved to another conversation of the AI, so this message may have gone there.", "The messages below are from another AI conversation."],
      ["세션이 AI와의 다른 대화로 넘어가서, 이 글은 그 대화로 갔을 수 있습니다.", "아래는 AI와 나눈 다른 대화입니다."],
    ]);
  });
});
