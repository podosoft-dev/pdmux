/**
 * What the presenter does with one feed item, as pure functions so every rule has a test:
 * whether to show it (`decideNotice`) and where a click goes (`noticeTarget`).
 */
import type { PersonalNotice, PersonalNoticeLocale, TerminalSlot } from "@pdmux/core";
import { settingKind, type NoticeSettings } from "./notice-settings";

export interface NoticeContext {
  settings: NoticeSettings;
  locale: string;
  /** This window has the focus and its page is visible. */
  inFront: boolean;
  /** The item's session has a pane on screen in this window. */
  onScreen: (item: PersonalNotice) => boolean;
  /** Ids this window already handled. */
  seen: ReadonlySet<string>;
}

export type NoticeDecision =
  | { show: false; reason: "seen" | "off" | "kind" | "bell" | "in-front" }
  | { show: true; title: string; body: string; path: string };

/** The item's words in `locale`, English for a language the feed does not carry. */
export function noticeWords(item: PersonalNotice, locale: string): { title: string; body: string } {
  const language: PersonalNoticeLocale = locale.toLowerCase().startsWith("ko") ? "ko" : "en";
  return item.text[language];
}

/**
 * Show unless the device turned it off, or the person is already looking at it: this window in
 * front with that session's pane on screen. An approval has no pane, so it always shows (when
 * allowed): reading the terminals is not reading the approval.
 */
export function decideNotice(item: PersonalNotice, context: NoticeContext): NoticeDecision {
  if (context.seen.has(item.id)) return { show: false, reason: "seen" };
  if (!context.settings.enabled) return { show: false, reason: "off" };
  if (!context.settings.kinds[settingKind(item.kind)]) return { show: false, reason: "kind" };
  if (item.kind === "session.notification" && item.source === "bell" && !context.settings.bell) return { show: false, reason: "bell" };
  if (context.inFront && item.session && context.onScreen(item)) return { show: false, reason: "in-front" };
  const words = noticeWords(item, context.locale);
  return { show: true, title: words.title, body: words.body, path: item.url };
}

/** A session the shell lists, as far as a click needs it. */
export interface KnownSession {
  hostId: string;
  slot: TerminalSlot;
}

export type NoticeTarget = { kind: "session"; slot: TerminalSlot } | { kind: "path"; path: string };

/**
 * Where a click on `item` goes: its session, opened the way the home screen's waiting list
 * opens one (`revealSession`), or its page (an approval's run).
 *
 * The session is looked up among the ones the shell lists, by engine id first and name second;
 * a session the list no longer has still opens by its name, as the grid does for a saved pane.
 */
export function noticeTarget(item: PersonalNotice, sessions: readonly KnownSession[]): NoticeTarget {
  const session = item.session;
  if (!session || !item.hostId) return { kind: "path", path: item.url };
  const onHost = sessions.filter((known) => known.hostId === item.hostId);
  const byId = onHost.find((known) => known.slot.sessionId === session.key || known.slot.tmuxId === session.key);
  const byName = onHost.find((known) => known.slot.session === session.name);
  const found = byId ?? byName;
  if (found) return { kind: "session", slot: found.slot };
  const tmux = /^\$\d+$/.test(session.key);
  const native = /^[0-9a-f-]{36}$/i.test(session.key);
  // A key that is neither id is the session's name (an engine that reported no id): tmux's.
  const backend = native ? "native" : "tmux";
  return {
    kind: "session",
    slot: {
      id: `${item.hostId}:${backend}:${session.key}`,
      hostId: item.hostId,
      kind: "attach",
      session: session.name,
      backend,
      ...(tmux ? { tmuxId: session.key } : {}),
      ...(native ? { sessionId: session.key } : {}),
    },
  };
}
