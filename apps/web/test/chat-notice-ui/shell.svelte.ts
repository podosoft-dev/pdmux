/** The shell as the chat's notices read it: the real inbox and panel over the answers the spec gives, and a grid of panes. */
import { defaultLayout, type TerminalLayout } from "@pdmux/core";
import { ChatInbox } from "../../src/lib/chat/chat-inbox.svelte";
import { ChatPanel } from "../../src/lib/chat/chat-panel.svelte";
import type { UnseenAnswer, UnseenRow } from "../../src/lib/chat/types";
import type { HostView } from "../../src/lib/dashboard/types";
import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";

const query = new URLSearchParams(location.search);
export const HOST = "11111111-1111-4111-8111-111111111111";
const names = ["issues", "deploy", "tasklist", "docs", "notes", "build", "review", "nightly", "cart"];
const nine = query.has("nine");
const long = query.has("long") ? "fix-42-coupon-total-negative-after-the-same-coupon-was-used-twice" : null;

/** `$4` (docs) has no id: no chat button. `run` puts a run's chip on the first pane, `tags` three tags. */
const slots = Array.from({ length: nine ? 9 : 4 }, (_, at) => ({
  id: `p${at + 1}`,
  kind: "attach" as const,
  hostId: HOST,
  session: at === 0 && long ? long : names[at]!,
  backend: "tmux" as const,
  ...(at === 3 ? {} : { tmuxId: `$${at + 1}` }),
  ...(at === 0 && query.has("tags") ? { tags: [{ name: "release", color: "#16a34a" }, { name: "urgent", color: "#dc2626" }, { name: "frontend", color: "#2563eb" }] } : {}),
}));

const layout: TerminalLayout = { ...defaultLayout(), mode: nine ? "split9" : "split4", focusId: "p1", slots };

const sessions = slots.map((slot, at) => ({
  name: slot.session,
  backend: "tmux",
  ...("tmuxId" in slot ? { tmuxId: slot.tmuxId } : {}),
  attached: 1,
  activity: { state: "idle", profile: "claude" },
  ...(at === 0 && query.has("run") ? { automation: { enabled: true, lease: { leaseId: "l1", run: { runId: "r1", label: "nightly fix", tags: ["ci"], dryRun: false } } } } : {}),
}));

/** `$8` runs in no pane. */
const report = (listed: readonly unknown[]) => [{ id: HOST, label: "build-01", enabled: true, online: true, connected: true, sessions: listed, reportedAt: null }] as unknown as HostView[];
const running = nine ? sessions : [...sessions, { name: names[7]!, backend: "tmux", tmuxId: "$8", attached: 0, activity: { state: "idle", profile: "claude" } }];
export const hosts = report(running);
/** What the host reported last. */
let reported = $state.raw(hosts);

// `seeded`: something was unseen before this page opened.
let answer: UnseenAnswer = { asOf: new Date().toISOString(), sessions: query.has("seeded") ? [{ hostId: HOST, backend: "tmux", sessionKey: "$1", hostLabel: "build-01", name: "issues", ended: false, endedAt: null, chat: null, notes: 1, answers: 0, waiting: null, last: { id: "old", kind: "note", at: new Date().toISOString(), text: "from before" } }] : [] };
const inbox = new ChatInbox({ unseen: async () => answer, seen: async () => undefined, seenAll: async () => undefined });
const chat = new ChatPanel();
/** The open chat reads its notes when the spec says that some came. */
const noteListeners = new Set<() => void>();

export const shell = {
  notes: new NoteCounts(),
  inbox,
  chat,
  view: "terminal",
  layout,
  feed: { get hosts() { return reported; }, now: Date.now(), onNotesChanged: (listener: () => void) => (noteListeners.add(listener), () => void noteListeners.delete(listener)), onConversationsChanged: () => () => {}, onChatSeen: () => () => {} },
};
export const useShellState = (): typeof shell => shell;

/** What the spec says is unseen now; the inbox reads it as the feed would tell it to. */
export interface Said {
  at: number;
  notes?: number;
  answers?: number;
  waiting?: UnseenRow["waiting"];
  text?: string;
  from?: string;
  kind?: "note" | "answer";
}
let serial = 0;
/** Returns when the messages came. */
async function say(all: Said[]): Promise<string> {
  serial += 1;
  const now = new Date(Date.now() - 1000 + serial);
  answer = {
    asOf: new Date(now.getTime() + 500).toISOString(),
    sessions: all.map((one): UnseenRow => {
      const notes = one.notes ?? 0;
      const answers = one.answers ?? 0;
      return {
        hostId: HOST, backend: "tmux", sessionKey: `$${one.at}`, hostLabel: "build-01", name: names[one.at - 1] ?? `s${one.at}`,
        ended: false, endedAt: null, chat: null, notes, answers, waiting: one.waiting ?? null,
        last: notes + answers === 0 ? null : {
          id: `m${serial}`, at: now.toISOString(), text: one.text ?? "Deploy is done.", kind: one.kind ?? "note",
          from: { kind: "session", hidden: false, key: "k", hostId: HOST, hostLabel: "build-02", backend: "tmux", sessionKey: "$2", name: one.from ?? "deploy", ended: false, endedAt: null },
        },
      };
    }),
  };
  await inbox.refresh();
  return now.toISOString();
}
Object.assign(window, {
  __say: say,
  /** The session whose newest message is on screen in the open chat. */
  __watching: () => inbox.watching,
  __notesChanged: () => { for (const listener of noteListeners) listener(); },
  __panel: () => ({ open: chat.open, key: chat.target?.sessionKey ?? null }),
  __show: (at: number) => chat.show({ hostId: HOST, backend: "tmux", sessionKey: `$${at}`, name: names[at - 1]!, host: "build-01" }),
  /** The host's next report is without this session. */
  __end: (at: number) => void (reported = report(running.filter((one) => !("tmuxId" in one) || one.tmuxId !== `$${at}`))),
  /** Who the box of a session is for, once something chose it. */
  __box: (key: string) => chat.drafts.get(`${HOST}/tmux/${key}`)?.to ?? null,
  __write: (key: string, text: string) => chat.drafts.set(`${HOST}/tmux/${key}`, { text, to: "ai" }),
});
