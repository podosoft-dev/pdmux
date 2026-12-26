import type { ChatPin } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import { ChatPanel, type PanelPlace } from "./chat-panel.svelte";
import { mergeTimeline, type TimelineItem } from "./timeline";
import type { ChatTarget } from "./types";

const time = (second: number): string => new Date(Date.UTC(2026, 11, 25, 10, 0, second)).toISOString();
const item = (kind: "note" | "message", second: number, name = `${kind}${second}`): TimelineItem => ({ kind, key: name, at: time(second) }) as TimelineItem;
const notes = (...seconds: number[]): TimelineItem[] => seconds.map((second) => item("note", second));
const messages = (...seconds: number[]): TimelineItem[] => seconds.map((second) => item("message", second));
const keys = (items: readonly TimelineItem[]): string[] => items.map(({ key }) => key);

describe("one order of notes and AI messages", () => {
  it("[TC-PDCOORD-245] holds back what is older than the oldest read of a source with more to come", () => {
    const first = mergeTimeline([{ items: notes(1, 5, 9), more: false }, { items: messages(6, 8), more: true }]);
    expect(keys(first.items)).toEqual(["message6", "message8", "note9"]);
    expect([first.more, first.next]).toEqual([true, [1]]);
    const whole = mergeTimeline([{ items: notes(1, 5, 9), more: false }, { items: messages(2, 6, 8), more: false }]);
    expect(keys(whole.items)).toEqual(["note1", "message2", "note5", "message6", "message8", "note9"]);
    expect([whole.more, whole.next]).toEqual([false, []]);
    // The step back only added above.
    expect(keys(whole.items).slice(-3)).toEqual(keys(first.items));
  });

  it("[TC-PDCOORD-245] shows nothing while a source with more has given nothing, and reads that one", () => {
    expect(mergeTimeline([{ items: notes(1), more: false }, { items: [], more: true }])).toEqual({ items: [], more: true, next: [1] });
  });

  it("[TC-PDCOORD-246] items of one time keep one order, also across a step back", () => {
    const held = mergeTimeline([{ items: [item("note", 5, "b")], more: true }, { items: [item("message", 5, "m")], more: false }]);
    expect(keys(held.items)).toEqual(["b"]);
    const all = mergeTimeline([{ items: [item("note", 5, "a"), item("note", 5, "b")], more: false }, { items: [item("message", 5, "m")], more: false }]);
    expect(keys(all.items)).toEqual(["a", "b", "m"]);
  });
});

const session = (name: string, more: Partial<ChatTarget> = {}): ChatTarget => ({ hostId: "h1", backend: "tmux", sessionKey: `$${name}`, name, host: "build-01", ...more });

function kept(): PanelPlace & { state: { open: boolean; pin: ChatPin | null } } {
  const state = { open: false, pin: null as ChatPin | null };
  return {
    state,
    get open() { return state.open; },
    get pin() { return state.pin; },
    setOpen: (open) => { state.open = open; },
    setPin: (pin) => { state.pin = pin; },
  };
}

describe("whose messages the panel shows", () => {
  it("[TC-PDCOORD-262] follows the focus, and a session opened by a press until the focus moves", () => {
    const panel = new ChatPanel();
    panel.follow(session("a"));
    panel.show(session("c"));
    expect(panel.target?.name).toBe("c");
    panel.follow(session("a"));
    expect(panel.target?.name).toBe("c");
    panel.follow(session("b"));
    expect(panel.target?.name).toBe("b");
  });

  it("[TC-PDCOORD-262] pinned, it stays with its session; another session's button moves the pin", () => {
    const panel = new ChatPanel();
    panel.follow(session("a"));
    panel.openHere();
    panel.togglePin();
    panel.follow(session("b"));
    expect(panel.target?.name).toBe("a");
    panel.show(session("c"));
    panel.follow(session("b"));
    expect([panel.target?.name, panel.pin?.name]).toEqual(["c", "c"]);
    panel.togglePin();
    expect(panel.pin).toBeNull();
  });

  it("[TC-PDCOORD-267] keeps its state in the layout only where there is one", () => {
    const place = kept();
    const panel = new ChatPanel();
    panel.show(session("a"));
    expect([panel.open, place.state.open]).toEqual([true, false]);
    panel.leave();
    expect(panel.open).toBe(false);
    panel.place = place;
    panel.show(session("a"));
    panel.togglePin();
    expect(place.state).toEqual({ open: true, pin: { hostId: "h1", backend: "tmux", sessionKey: "$a", name: "a" } });
  });

  it("[TC-PDCOORD-256] an ended session is neither pinned nor taken for the one with its id now", () => {
    const panel = new ChatPanel();
    panel.show(session("a", { endedAt: time(1) }));
    panel.togglePin();
    expect([panel.pin, panel.showing(session("a"))]).toEqual([null, false]);
  });
});

describe("what was written for a session that is gone", () => {
  const host = (sessions: { tmuxId: string; createdAt?: number }[], online = true, id = "h1") => ({
    id,
    online,
    sessions: sessions.map((one) => ({ name: "n", backend: "tmux" as const, attached: 0, windows: 1, ...one })),
  });
  const written = (): ChatPanel => {
    const panel = new ChatPanel();
    panel.drafts.set("h1/tmux/$a", { text: "for the old one", to: "ai" });
    return panel;
  };

  it("[TC-PDCOORD-256] is forgotten once an online host no longer reports the session", () => {
    const panel = written();
    panel.reported([host([{ tmuxId: "$a" }, { tmuxId: "$b" }])]);
    panel.reported([host([], false)]);
    expect(panel.drafts.size).toBe(1);
    panel.reported([host([{ tmuxId: "$b" }])]);
    expect(panel.drafts.size).toBe(0);
  });

  it("[TC-PDCOORD-256] is forgotten when its id names a session created at another time", () => {
    const panel = written();
    panel.reported([host([{ tmuxId: "$a", createdAt: 100 }])]);
    panel.reported([host([{ tmuxId: "$a" }])]);
    panel.reported([host([{ tmuxId: "$a", createdAt: 100 }])]);
    expect(panel.drafts.size).toBe(1);
    panel.reported([host([{ tmuxId: "$a", createdAt: 200 }])]);
    expect(panel.drafts.size).toBe(0);
  });

  it("[TC-PDCOORD-256] is kept while nothing says the session ended", () => {
    const panel = written();
    panel.reported([host([{ tmuxId: "$b" }])]);
    panel.reported([host([{ tmuxId: "$b" }])]);
    expect(panel.drafts.size).toBe(1);
  });
});
