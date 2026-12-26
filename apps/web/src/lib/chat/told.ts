/**
 * What this window has told a person already, so that the chat's preview and notice and the personal
 * notification (`notice-presenter.svelte`) do not tell one happening twice.
 */
import type { ChatInbox } from "./chat-inbox.svelte";
import { chatKey } from "./model";
import type { ChatLine, ChatRef } from "./types";

/** How long "told" holds for a happening the two sources name by different things. */
export const TOLD_FOR_MS = 60_000;

/** A personal notification names a session by its host and key, not its engine. */
type Told = Pick<ChatRef, "hostId" | "sessionKey">;
const sessionOf = (ref: Told): string => `${ref.hostId}/${ref.sessionKey}`;
/** A note, the end of an answer and a question are three things to be told of: one never stands for another. */
export type ToldKind = "note" | "answer" | "ask";

export class ToldLedger {
  private readonly notes = new Map<string, string>();
  private readonly app = new Map<string, number>();
  private readonly os = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** A preview or a notice showed this message to the person: the window was visible and in front (`tellArrivals`). */
  shown(ref: Told, line: Pick<ChatLine, "kind" | "at"> | null): void {
    if (line?.kind !== "note") return;
    const key = sessionOf(ref);
    if ((this.notes.get(key) ?? "") < line.at) this.notes.set(key, line.at);
  }

  /** The newest note a preview or a notice showed for the session, or "". */
  noteShownUpTo(ref: Told): string {
    return this.notes.get(sessionOf(ref)) ?? "";
  }

  toldInApp(ref: Told, kind: ToldKind): void {
    this.app.set(`${sessionOf(ref)} ${kind}`, this.now());
  }

  toldByNotification(ref: Told): void {
    this.os.set(sessionOf(ref), this.now());
  }

  inApp(ref: Told, kind: ToldKind): boolean {
    return this.recent(this.app.get(`${sessionOf(ref)} ${kind}`));
  }

  byNotification(ref: Told): boolean {
    return this.recent(this.os.get(sessionOf(ref)));
  }

  private recent(at: number | undefined): boolean {
    return at !== undefined && this.now() - at < TOLD_FOR_MS;
  }
}

const ledgers = new WeakMap<ChatInbox, ToldLedger>();

/** One ledger a window: a window has one inbox. */
export function toldOf(inbox: ChatInbox): ToldLedger {
  let ledger = ledgers.get(inbox);
  if (!ledger) ledgers.set(inbox, (ledger = new ToldLedger()));
  return ledger;
}

/**
 * Whether a note that waits was shown here: something of the session's notes was shown or seen, and
 * no unseen note newer than that is known.
 */
export function noteToldHere(inbox: ChatInbox, ledger: ToldLedger, ref: ChatRef): boolean {
  const shown = [ledger.noteShownUpTo(ref), inbox.seenUpTo(ref).notesAt ?? ""].sort().at(-1) ?? "";
  if (!shown) return false;
  const row = inbox.rows.get(chatKey(ref));
  return !(row && row.notes > 0 && row.last?.kind === "note" && row.last.at > shown);
}
