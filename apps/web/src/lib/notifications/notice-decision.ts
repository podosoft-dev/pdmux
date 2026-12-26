/**
 * What the presenter does with one feed item, as pure functions so every rule has a test:
 * whether to show it (`decideNotice`) and where a click goes (`noticeTarget`).
 */
import type { PersonalNotice, PersonalNoticeLocale, PersonalNoticeSession, TerminalSlot } from "@pdmux/core";
import type { ChatTarget } from "#lib/chat/types.js";
import { chatRef } from "#lib/chat/model.js";
import { settingKind, type NoticeSettings } from "./notice-settings";

export interface NoticeContext {
  settings: NoticeSettings;
  locale: string;
  /** This window has the focus and its page is visible. */
  inFront: boolean;
  /** This window shows what the item is about: its session's pane, or the session's chat for a note that waits. */
  onScreen: (item: PersonalNotice) => boolean;
  /** The chat told this window of it already (a preview, a notice, the thread): it is not told again. */
  told?: (item: PersonalNotice) => boolean;
  /** Ids this window already handled. */
  seen: ReadonlySet<string>;
}

export type NoticeDecision =
  | { show: false; reason: "seen" | "off" | "kind" | "bell" | "in-front" | "told" }
  | { show: true; title: string; body: string; path: string };

/** The item's words in `locale`, English for a language the feed does not carry. */
export function noticeWords(item: PersonalNotice, locale: string): { title: string; body: string } {
  const language: PersonalNoticeLocale = locale.toLowerCase().startsWith("ko") ? "ko" : "en";
  return item.text[language];
}

/**
 * Show unless the device turned it off, or the person is already looking at it: this window in
 * front with that session's pane on screen. An approval has no pane, so it always shows (when
 * allowed): reading the terminals is not reading the approval. A note that waits is not in the
 * pane either, so only that session's open chat keeps it quiet (`onScreen`), or that the chat showed it
 * here already (`told`).
 */
export function decideNotice(item: PersonalNotice, context: NoticeContext): NoticeDecision {
  if (context.seen.has(item.id)) return { show: false, reason: "seen" };
  if (!context.settings.enabled) return { show: false, reason: "off" };
  if (!context.settings.kinds[settingKind(item.kind)]) return { show: false, reason: "kind" };
  if (item.kind === "session.notification" && item.source === "bell" && !context.settings.bell) return { show: false, reason: "bell" };
  if (context.inFront && item.session && context.onScreen(item)) return { show: false, reason: "in-front" };
  if (context.told?.(item)) return { show: false, reason: "told" };
  const words = noticeWords(item, context.locale);
  return { show: true, title: words.title, body: words.body, path: item.url };
}

/** A session the shell lists, as far as a click needs it. */
export interface KnownSession {
  hostId: string;
  slot: TerminalSlot;
  /** Its notes are on another server (a server's host in the desktop app): a panel here would show none. */
  notesElsewhere?: boolean;
}

export type NoticeTarget = { kind: "session"; slot: TerminalSlot } | { kind: "chat"; target: ChatTarget } | { kind: "path"; path: string };

/**
 * Where a click on `item` goes: its session, opened the way the home screen's waiting list
 * opens one (`revealSession`), the session's chat for a note that waits there, or its page
 * (an approval's run).
 *
 * The session is looked up among the ones the shell lists, by engine id first and name second;
 * a session the list no longer has still opens by its name, as the grid does for a saved pane.
 */
export function noticeTarget(item: PersonalNotice, sessions: readonly KnownSession[]): NoticeTarget {
  const { session, hostId } = item;
  if (!session || !hostId) return { kind: "path", path: item.url };
  const onHost = sessions.filter((known) => known.hostId === hostId);
  const byId = onHost.find((known) => known.slot.sessionId === session.key || known.slot.tmuxId === session.key);
  if (item.kind === "note.waiting" && !onHost.some((known) => known.notesElsewhere)) {
    // ⚠ BY ITS ID ONLY: another session of that name has other notes. One without an id is opened itself.
    const slot = byId?.slot ?? keySlot(hostId, session);
    const ref = chatRef(slot);
    if (ref) return { kind: "chat", target: { ...ref, name: slot.session ?? session.name, host: item.hostName } };
  }
  const byName = onHost.find((known) => known.slot.session === session.name);
  return { kind: "session", slot: (byId ?? byName)?.slot ?? keySlot(hostId, session) };
}

/** The session by what the item says of it alone. */
function keySlot(hostId: string, session: PersonalNoticeSession): TerminalSlot {
  const tmux = /^\$\d+$/.test(session.key);
  const native = /^[0-9a-f-]{36}$/i.test(session.key);
  // A key that is neither id is the session's name (an engine that reported no id): tmux's.
  const backend = native ? "native" : "tmux";
  return {
    id: `${hostId}:${backend}:${session.key}`,
    hostId,
    kind: "attach",
    session: session.name,
    backend,
    ...(tmux ? { tmuxId: session.key } : {}),
    ...(native ? { sessionId: session.key } : {}),
  };
}
