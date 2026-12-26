import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatInbox, type Arrival } from "./chat-inbox.svelte";
import { ChatPanel } from "./chat-panel.svelte";
import { chatKey } from "./model";
import type { Preview } from "./notice-model";
import { PanePreviews } from "./pane-previews.svelte";
import { tellArrivals } from "./tell-arrivals";
import { noteToldHere, toldOf } from "./told";
import type { ChatLine, ChatRef, UnseenRow, Waiting } from "./types";

vi.mock("$app/state", () => ({ page: { url: new URL("http://localhost/terminal") } }));
vi.mock("$app/navigation", () => ({ goto: vi.fn() }));

const AT = "2026-12-25T10:00:00.000Z";
const ref: ChatRef = { hostId: "h1", backend: "tmux", sessionKey: "$1" };
const KEY = chatKey(ref);
const line = (kind: ChatLine["kind"]): ChatLine => ({ id: `${kind}1`, kind, at: AT, text: `the ${kind}` });
const ask: Waiting = { id: "q1", kind: "question", text: "Which one?" };
const row = (more: Partial<UnseenRow> = {}): UnseenRow => ({
  ...ref, hostLabel: "build-01", name: "issues", ended: false, endedAt: null, chat: null, notes: 1, answers: 0, waiting: null, last: line("note"), ...more,
});

/** One arrival told in a window: whether it is in front, and whether a pane there has room for the card. */
async function tell(arrival: Pick<Arrival, "message" | "waiting">, { inFront = true, room = false, notified = false } = {}) {
  const inbox = new ChatInbox({ unseen: async () => ({ sessions: [row()], asOf: AT }), seen: async () => undefined, seenAll: async () => undefined });
  await inbox.refresh();
  const previews = new PanePreviews(() => true);
  if (room) previews.offer(KEY);
  if (notified) toldOf(inbox).toldByNotification(ref);
  const notices: Preview[] = [];
  const chat = new ChatPanel();
  tellArrivals([{ key: KEY, row: row(), ...arrival }], {
    source: { inbox, chat },
    previews,
    place: () => ({ paneShows: () => true, listed: () => false }),
    inFront: () => inFront,
    notify: (_key, preview, open) => {
      notices.push(preview);
      open();
    },
  });
  const ledger = toldOf(inbox);
  const card = previews.of(KEY);
  previews.dismiss(KEY);
  const box = chat.open && chat.target?.sessionKey === "$1" ? (chat.drafts.get(KEY)?.to ?? "unchosen") : "closed";
  return { card, notices, box, note: noteToldHere(inbox, ledger, ref), ask: ledger.inApp(ref, "ask"), answer: ledger.inApp(ref, "answer") };
}

const message = (kind: ChatLine["kind"]): Pick<Arrival, "message" | "waiting"> => ({ message: { line: line(kind), count: 1 }, waiting: null });

describe("what counts as told", () => {
  it("[TC-PDCOORD-277] a note in a window that is not in front keeps its notification", async () => {
    expect((await tell(message("note"), { room: true })).note).toBe(true);
    const behind = await tell(message("note"), { room: true, inFront: false });
    expect([behind.card?.line?.text, behind.note]).toEqual(["the note", false]);
  });

  it("[TC-PDCOORD-277] a note or an answer never stands for the AI's question", async () => {
    const note = await tell(message("note"));
    expect([note.note, note.ask, note.answer]).toEqual([true, false, false]);
    const answer = await tell(message("answer"));
    expect([answer.ask, answer.answer]).toEqual([false, true]);
    const asked = await tell({ message: null, waiting: ask });
    expect([asked.ask, asked.answer]).toEqual([true, false]);
  });

  it("[TC-PDCOORD-277] a note that came with a question is counted on its card, and not told", async () => {
    const both = await tell({ ...message("note"), waiting: ask }, { room: true });
    expect([both.card?.ask?.id, both.ask, both.note]).toEqual(["q1", true, false]);
  });

  it("[TC-PDCOORD-276] a note that came with a question a notification told already is told by itself", async () => {
    const { notices } = await tell({ ...message("note"), waiting: ask }, { notified: true });
    expect(notices.map((one) => [one.line?.text, one.ask])).toEqual([["the note", null]]);
    expect((await tell({ message: null, waiting: ask }, { notified: true })).notices).toEqual([]);
  });
});

describe("what a notice opens", () => {
  it("[TC-PDCOORD-205] [TC-PDCOORD-276] [TC-PDCOORD-319] the box is for a note where the notice was about one, not about an answer or a question", async () => {
    expect((await tell(message("note"))).box).toBe("note");
    expect((await tell(message("answer"))).box).toBe("unchosen");
    expect((await tell({ ...message("note"), waiting: ask })).box).toBe("unchosen");
  });
});

describe("a pane with no room for the card", () => {
  it("[TC-PDCOORD-274] [TC-PDCOORD-275] its message is told as a notice, and by the card as soon as there is room", async () => {
    const small = await tell(message("note"));
    expect([small.card, small.notices.length]).toEqual([undefined, 1]);
    const wide = await tell(message("note"), { room: true });
    expect([wide.card?.line?.text, wide.notices.length]).toEqual(["the note", 0]);
  });

  it("[TC-PDCOORD-274] two panes of one session offer room until both are gone", () => {
    const previews = new PanePreviews(() => true);
    const [first, second] = [previews.offer(KEY), previews.offer(KEY)];
    first();
    expect(previews.draws(KEY)).toBe(true);
    second();
    expect(previews.draws(KEY)).toBe(false);
  });
});

describe("the store of previews", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("[TC-PDCOORD-274] listens to the page only while there is a card", () => {
    const page = { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: "visible" };
    vi.stubGlobal("document", page);
    const previews = new PanePreviews();
    previews.put(KEY, { key: KEY, row: row(), ...message("note") });
    previews.dismiss(KEY);
    expect([page.addEventListener.mock.calls.length, page.removeEventListener.mock.calls.length]).toEqual([1, 1]);
    expect(page.removeEventListener.mock.calls[0]![1]).toBe(page.addEventListener.mock.calls[0]![1]);
  });
});
