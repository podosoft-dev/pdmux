import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatInbox } from "./chat-inbox.svelte";
import { chatKey } from "./model";
import type { ChatLine, ChatRef, SeenTimes, UnseenRow } from "./types";

/**
 * tmux gives a number again. The counts can have a message of the next session with it before they say that the one
 * before ended: until then both are filed under the one number, and from then on under two names.
 */

const ref: ChatRef = { hostId: "h1", backend: "tmux", sessionKey: "$1" };
const START = Date.UTC(2026, 11, 25, 10, 0, 0);
const at = (second: number): string => new Date(START + second * 1_000).toISOString();

interface Life {
  /** When its messages came, in seconds; the text of one is its session's name and its place. */
  name: string;
  messages: number[];
  ended?: number;
  /** Ended at no known time: named by this AI chat. */
  chat?: string;
}
const linesOf = ({ name, messages }: Life, until: number): ChatLine[] =>
  messages.filter((second) => second <= until).map((second, index) => ({ kind: "answer", id: `${name}${index + 1}`, at: at(second), text: `${name}${index + 1}` }));

function rowOf(lives: readonly Life[], until: number, over = false): UnseenRow[] {
  const lines = lives.flatMap((life) => linesOf(life, until));
  const life = lives.at(-1)!;
  return lines.length === 0 ? [] : [{
    ...ref, hostLabel: "build-01", name: life.name, ended: over, endedAt: over && life.ended !== undefined ? at(life.ended) : null, chat: over ? (life.chat ?? null) : null,
    notes: 0, answers: lines.length, waiting: null, last: lines.at(-1)!,
  }];
}

/** What a server answers at `now` where the ends of the first `ends` sessions are known, and the rest are taken for one. */
const answer = (lives: readonly Life[], now: number, ends: number): UnseenRow[] =>
  [...lives.slice(0, ends).flatMap((life) => rowOf([life], now, true)), ...rowOf(lives.slice(ends), now)];

function inbox() {
  let given = { sessions: [] as UnseenRow[], asOf: at(0) };
  const told: string[] = [];
  const seen: [string, SeenTimes][] = [];
  const store = new ChatInbox({
    unseen: async () => given,
    seen: async (named, upTo) => void seen.push([chatKey(named), upTo]),
    seenAll: async () => undefined,
  });
  store.onArrivals((arrivals) => told.push(...arrivals.flatMap((came) => (came.message ? [came.message.line.text] : []))));
  return {
    store, told, seen,
    read: async (sessions: UnseenRow[], second: number) => {
      given = { sessions, asOf: at(second) };
      await store.refresh();
    },
  };
}

const OLD: Life = { name: "old", messages: [5], ended: 20 };
const NEW: Life = { name: "new", messages: [22] };

describe("a number that is another session's now", () => {
  afterEach(() => vi.useRealTimers());

  it.each([
    ["when it ended", OLD],
    ["its chat, where nothing says when", { ...OLD, ended: undefined, chat: "c1" }],
  ])("[TC-PDCOORD-327] what was told of the one before is not told again when its end is known last, named by %s", async (_name, old) => {
    const one = inbox();
    await one.read([], 0);
    await one.read(answer([old, NEW], 6, 0), 6);
    await one.read(answer([old, NEW], 23, 0), 23);
    expect(one.told).toEqual(["old1", "new1"]);
    await one.read(answer([old, NEW], 25, 1), 25);
    await one.read(answer([old, NEW], 30, 1), 30);
    expect(one.told).toEqual(["old1", "new1"]);
    expect(one.store.sessions).toBe(2);
  });

  it("[TC-PDCOORD-327] every message is told at most once and the newest of each session once, whichever reads were missed", async () => {
    const lives: Life[] = [{ name: "a", messages: [5, 15], ended: 20 }, { name: "b", messages: [25, 30], ended: 33 }, { name: "c", messages: [38, 45] }];
    const seconds = [6, 12, 17, 23, 27, 31, 36, 41, 47];
    const wrong: string[] = [];
    for (const late of [0, 6, 14]) {
      for (let missed = 0; missed < 2 ** seconds.length; missed += 1) {
        const one = inbox();
        await one.read([], 0);
        for (const now of [...seconds.filter((_second, bit) => !(missed & (2 ** bit))), 55]) {
          await one.read(answer(lives, now, lives.filter(({ ended }) => ended !== undefined && ended + late <= now).length), now);
        }
        const times = (text: string): number => one.told.filter((told) => told === text).length;
        if (new Set(one.told).size < one.told.length || ["a2", "b2", "c2"].some((text) => times(text) !== 1)) wrong.push(`${late}/${missed.toString(2)}: ${one.told.join(" ")}`);
      }
    }
    expect([wrong.length, wrong.slice(0, 5)]).toEqual([0, []]);
  });

  it("[TC-PDCOORD-327] [TC-PDCOORD-326] what was on screen of the one before is not told when its end is known last, and the server hears of it by its ended name", async () => {
    vi.useFakeTimers();
    const one = inbox();
    await one.read([], 0);
    one.store.see(ref, { answersAt: at(3) });
    await vi.advanceTimersByTimeAsync(0);
    // Held back for the pace: the server knows of the first only.
    one.store.see(ref, { answersAt: at(5) });
    one.store.see(ref, { answersAt: at(22) });
    await one.read(answer([OLD, NEW], 25, 1), 25);
    expect([one.told, one.store.sessions]).toEqual([[], 0]);
    expect(one.store.seenUpTo({ ...ref, endedAt: at(20) })).toEqual({ answersAt: at(5) });
    expect(one.store.seenUpTo(ref)).toEqual({ answersAt: at(22) });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(one.seen).toEqual([["h1/tmux/$1", { answersAt: at(3) }], ["h1/tmux/$1", { answersAt: at(22) }], [`h1/tmux/$1@${at(20)}`, { answersAt: at(5) }]]);
  });
});
