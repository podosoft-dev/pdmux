import { describe, expect, it } from "vitest";
import type { Summary } from "#lib/conversations/model.js";
import type { HostView } from "#lib/dashboard/types.js";
import { choices, isTaken, queryAt, resolve, tagKey, withoutQuery, type Known, type Tag } from "./tag-model";

type Session = Partial<HostView["sessions"][number]> & { name: string };

const lease = (run: boolean) => ({
  enabled: true,
  pending: null,
  lease: { leaseId: "l1", expiresAt: "2027-01-02T00:00:00.000Z", intervenedAt: null, ...(run ? { run: { runId: "r1", label: "Nightly", tags: [] } } : {}) },
});
const host = (id: string, label: string, sessions: Session[], more: Partial<HostView> = {}): HostView =>
  ({ id, label, online: true, connected: true, sessions: sessions.map((one, at) => ({ backend: "tmux", tmuxId: `$${at + 1}`, createdAt: 100 + at, ...one })), ...more }) as never;
const chat = (hostId: string, sessionKey: string, more: Partial<Summary> = {}): Summary =>
  ({ id: `c-${hostId}-${sessionKey}`, hostId, backend: "tmux", sessionKey, connected: true, provider: "claude", state: "idle", ...more }) as never;

const build = host("h1", "build-01", [{ name: "claude-1" }, { name: "deploy" }, { name: "nightly", automation: lease(true) }, { name: "flow-0123456789abcdef" }]);
const lab = host("h2", "lab-02", [{ name: "claude-1" }, { name: "\ud55c\uae00 \uc138\uc158" }]);
const known = (over: Partial<Known> = {}): Known => ({ hosts: [build, lab], chats: [chat("h1", "$1")], muted: () => false, ...over });
const session = (hostId: string, sessionKey: string, name: string, more: object = {}): Tag => ({ kind: "session", hostId, backend: "tmux", sessionKey, name, host: hostId, ...more });
const whole = (hostId: string): Tag => ({ kind: "host", hostId, host: hostId });
const named = (rows: readonly { name: string; hostId: string }[]): string[] => rows.map((row) => `${row.hostId}/${row.name}`);
const offered = (text: string, over: Partial<Known> = {}, first = "h1"): string[] =>
  choices(known(over), text, first).map(({ tag, receivers }) => (tag.kind === "host" ? `${tag.hostId}: ${receivers}` : `${tag.hostId}/${tag.name}`));

describe("the @ that is being written", () => {
  it("[TC-PDCOORD-419] starts at a line's or a word's start and ends with a blank", () => {
    expect(queryAt("@", 1)).toEqual({ from: 0, to: 1, text: "" });
    expect(queryAt("ask @cla", 8)).toEqual({ from: 4, to: 8, text: "cla" });
    expect(queryAt("one\n@b", 6)).toEqual({ from: 4, to: 6, text: "b" });
    // The caret inside the word: what stands behind it goes with the word.
    expect(queryAt("ask @claude now", 7)).toEqual({ from: 4, to: 11, text: "cl" });
    expect(queryAt("@\ud55c", 2)).toEqual({ from: 0, to: 2, text: "\ud55c" });
    expect(queryAt("🚀 @b", 5)).toEqual({ from: 3, to: 5, text: "b" });
  });

  it("[TC-PDCOORD-424] an address, a closed word and a caret elsewhere are text", () => {
    for (const [text, caret] of [["me@example.com", 14], ["@claude-1 hi", 12], ["hi @claude", 2], ["", 0]] as const) expect(queryAt(text, caret)).toBeNull();
  });

  it("[TC-PDCOORD-419] is taken out with one of the two blanks around it", () => {
    const cut = (text: string, caret: number) => withoutQuery(text, queryAt(text, caret)!);
    expect(cut("ask @cl now", 7)).toEqual({ text: "ask now", caret: 4 });
    expect(cut("@cl now", 3)).toEqual({ text: "now", caret: 0 });
    expect(cut("ask @cl", 7)).toEqual({ text: "ask ", caret: 4 });
    expect(cut("one\n@cl\ntwo", 7)).toEqual({ text: "one\n\ntwo", caret: 4 });
  });
});

describe("what can be picked", () => {
  it("[TC-PDCOORD-419] each host and its sessions, the open chat's host first", () => {
    expect(offered("")).toEqual(["h1: 2", "h1/claude-1", "h1/deploy", "h1/nightly", "h1/flow-0123456789abcdef", "h2: 2", "h2/claude-1", "h2/\ud55c\uae00 \uc138\uc158"]);
    expect(offered("", {}, "h2")[0]).toBe("h2: 2");
  });

  it("[TC-PDCOORD-419] the name narrows it, by session and by host, in any case and however Korean is composed", () => {
    expect(offered("CLAUDE")).toEqual(["h1/claude-1", "h2/claude-1"]);
    expect(offered("lab")).toEqual(["h2: 2", "h2/claude-1", "h2/\ud55c\uae00 \uc138\uc158"]);
    expect(offered("lab/claude")).toEqual(["h2/claude-1"]);
    expect(offered("claude@lab")).toEqual(["h2/claude-1"]);
    expect(offered("\ud55c\uae00".normalize("NFD"))).toEqual(["h2/\ud55c\uae00 \uc138\uc158"]);
    expect(offered("nobody")).toEqual([]);
  });

  it("[TC-PDCOORD-430] what carries the query in its own name comes before what only its host's name lets in", () => {
    const mini = host("h1", "mac-mini", [{ name: "checkout" }, { name: "notes" }, { name: "mac-review" }]);
    const other = host("h2", "lab", [{ name: "mac-build" }]);
    const over = { hosts: [mini, other], chats: [] };
    expect(offered("mac", over)).toEqual(["h1: 3", "h1/mac-review", "h2/mac-build", "h1/checkout", "h1/notes"]);
    expect(offered("mini", over)).toEqual(["h1: 3", "h1/checkout", "h1/notes", "h1/mac-review"]);
    expect(offered("mini/notes", over)).toEqual(["h1/notes"]);
    expect(offered("", over)).toEqual(["h1: 3", "h1/checkout", "h1/notes", "h1/mac-review", "h2: 1", "h2/mac-build"]);
  });

  it("[TC-PDCOORD-419] names with blanks, @, emoji and letters written from the right are found by any part of them", () => {
    const odd = host("h4", "\u05de\u05d7\u05e9\u05d1 1", [{ name: "my session 2" }, { name: "ops@night" }, { name: "🚀 ship" }, { name: "\u0627\u062e\u062a\u0628\u0627\u0631-3" }]);
    const hosts = [odd];
    expect(offered("2", { hosts })).toEqual(["h4/my session 2"]);
    expect(offered("ops@night", { hosts })).toEqual(["h4/ops@night"]);
    expect(offered("🚀", { hosts })).toEqual(["h4/🚀 ship"]);
    expect(offered("\u0627\u062e", { hosts })).toEqual(["h4/\u0627\u062e\u062a\u0628\u0627\u0631-3"]);
    expect(offered("\u05de\u05d7/ship", { hosts })).toEqual(["h4/🚀 ship"]);
  });

  it("[TC-PDCOORD-421] only what can receive: notes off without an AI chat, and another organization's host without one, are left out", () => {
    const muted = (ref: { sessionKey: string }) => ref.sessionKey === "$1";
    expect(offered("claude", { muted })).toEqual(["h1/claude-1"]);
    const shared = { ...lab, sharing: { origin: "team", share: { teamId: "t", teamName: "T", level: "operate" } } } as never;
    expect(offered("", { hosts: [build, shared] })).not.toContain("h2/claude-1");
    expect(offered("lab", { hosts: [shared], chats: [chat("h2", "$1")] })).toEqual(["h2: 1", "h2/claude-1"]);
    const view = { ...lab, sharing: { origin: "team", share: { teamId: "t", teamName: "T", level: "view" } } } as never;
    expect(offered("lab", { hosts: [view], chats: [chat("h2", "$1")] })).toEqual([]);
  });

  it("[TC-PDCOORD-421] a host whose sessions are all a workflow's is not offered as a whole", () => {
    const flows = host("h3", "flows", [{ name: "nightly", automation: lease(true) }]);
    expect(offered("", { hosts: [flows] })).toEqual(["h3/nightly"]);
  });
});

describe("who receives", () => {
  it("[TC-PDCOORD-420] the session that was picked, and not the one of its name on another host", () => {
    const { to, gone } = resolve([session("h2", "$1", "claude-1")], known());
    expect([named(to), gone]).toEqual([["h2/claude-1"], []]);
  });

  it("[TC-PDCOORD-420] not the next session that got the tmux id", () => {
    const { to, gone } = resolve([session("h1", "$2", "deploy", { born: 7 })], known());
    expect([to, named(gone as never)]).toEqual([[], ["h1/deploy"]]);
    // One with an AI chat is found as well, and is the same one in the host.
    expect(resolve([session("h1", "$1", "claude-1", { born: 100 }), whole("h1")], known())).toMatchObject({ to: [{ sessionKey: "$1", ai: "c-h1-$1" }, { sessionKey: "$2" }], gone: [] });
    expect(named(resolve([session("h1", "$2", "renamed", { born: 101 })], known()).to)).toEqual(["h1/deploy"]);
  });

  it("[TC-PDCOORD-421] of a host every session that can receive now, once, without a workflow's", () => {
    const tags = [whole("h1"), session("h1", "$1", "claude-1")];
    expect(named(resolve(tags, known()).to)).toEqual(["h1/claude-1", "h1/deploy"]);
    const grown = { ...build, sessions: [...build.sessions, { name: "new", backend: "tmux", tmuxId: "$9" }] } as HostView;
    expect(named(resolve(tags, known({ hosts: [grown] })).to)).toEqual(["h1/claude-1", "h1/deploy", "h1/new"]);
    // One that a person picks by itself is theirs to pick.
    expect(named(resolve([whole("h1"), session("h1", "$3", "nightly")], known()).to)).toEqual(["h1/claude-1", "h1/deploy", "h1/nightly"]);
  });

  it("[TC-PDCOORD-421] a tool that holds a session is no workflow", () => {
    const held = host("h3", "held", [{ name: "tool", automation: lease(false) }]);
    expect(named(resolve([whole("h3")], known({ hosts: [held] })).to)).toEqual(["h3/tool"]);
  });

  it("[TC-PDCOORD-422] the AI where its chat is connected, else a note", () => {
    const ways = (chats: Summary[]) => resolve([whole("h1")], known({ chats })).to.map((one) => one.ai ?? "note");
    expect(ways([chat("h1", "$1")])).toEqual(["c-h1-$1", "note"]);
    expect(ways([chat("h1", "$1", { connected: false }), chat("h2", "$2")])).toEqual(["note", "note"]);
  });
});

it("[TC-PDCOORD-420] a tag is known by its host and id, so the same one is taken once", () => {
  const tags = [session("h1", "$1", "claude-1"), whole("h1")];
  expect(isTaken(tags, session("h1", "$1", "other"))).toBe(true);
  expect(isTaken(tags, session("h2", "$1", "claude-1"))).toBe(false);
  expect(new Set([...tags, whole("h2")].map(tagKey)).size).toBe(3);
  // The next session with a tmux id is another one, unless a creation time is not known.
  const old = [session("h1", "$1", "claude-1", { born: 1 })];
  expect([isTaken(old, session("h1", "$1", "claude-1", { born: 2 })), isTaken(old, session("h1", "$1", "claude-1"))]).toEqual([false, true]);
});
