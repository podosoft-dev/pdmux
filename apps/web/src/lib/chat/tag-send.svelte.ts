import { ApiError } from "@podosoft/podokit-api-client";
import { conversationsApi } from "#lib/conversations/api.js";
import { failure, receipt, type Result } from "#lib/conversations/dispatch.js";
import type { Dispatch, Outgoing } from "#lib/conversations/model.js";
import { notesApi } from "#lib/notes/api.js";
import type { NoteSessionRef } from "#lib/notes/types.js";
import { noteRefOf } from "./model";
import { sessionTag, tagKey, type HostTag, type Named, type Receiver, type Tag } from "./tag-model";

export interface TagCalls {
  send(chat: string, text: string, requestId: string): Promise<{ dispatch: Dispatch; outgoing?: Outgoing }>;
  /** ⚠ A SERVER UP TO 0.34.1 REFUSES THE NUMBER (`VALIDATION_ERROR`). */
  note(ref: NoteSessionRef, text: string, requestId?: string): Promise<unknown>;
}

/**
 * `failed`: the server refused it. `lost`: no answer came, and sending again is safe. `unsure`: nobody can tell whether it
 * arrived, so only the person sends it again (`ComposerState.rewrite`). `gone`: the session ended or takes nothing.
 */
export type TagState = "sending" | "sent" | "failed" | "lost" | "unsure" | "gone";

export interface TagRow {
  key: string;
  to: Receiver;
  state: TagState;
  /** Why it failed, or why the lost one could not go again: what the call threw, and for a prompt what that means. */
  cause?: unknown;
  result?: Result;
  /** The answer was lost, and the session takes nothing by now: it was not sent again. */
  away?: boolean;
}
type Ended = Pick<TagRow, "state" | "cause" | "result">;

const calls: TagCalls = { send: conversationsApi.send, note: notesApi.send };
/** So many go at a time: a whole host can be many sessions. */
const AT_ONCE = 4;

const AGAIN: readonly TagState[] = ["failed", "lost", "gone"];

/**
 * One text on its way to several sessions, each by the way its own chat would send it, and what came of each.
 *
 * ⚠ AGAIN IS NEVER TWICE. What had no answer goes again with its number, which the server takes once, a prompt's and a
 * note's alike. Words alone prove nothing: the same ones can have been left a moment before, or can still be on their way.
 */
export class TagBatch {
  rows = $state.raw<readonly TagRow[]>([]);
  running = $state(false);
  private work: Promise<void> | null = null;
  /** The numbers of the tries nobody knows the end of, by `TagRow.key`. */
  private readonly lost = new Map<string, string>();

  constructor(
    readonly text: string,
    to: readonly Receiver[],
    gone: readonly Named[],
    private readonly api: TagCalls = calls,
    /** The tagged hosts where nobody could receive. */
    readonly empty: readonly HostTag[] = [],
  ) {
    const row = (one: Receiver, state: TagState): TagRow => ({ key: tagKey(sessionTag(one)), to: one, state });
    this.rows = [...to.map((one) => row(one, "sending")), ...gone.map((one) => row(one, "gone"))];
  }

  /** How many another press would try. */
  get again(): number {
    return this.rows.filter((row) => AGAIN.includes(row.state)).length;
  }

  get failed(): number {
    return this.rows.filter((row) => row.state !== "sent" && row.state !== "sending").length + this.empty.length;
  }

  /**
   * Who its words can be written again for: those that did not get them, and only without any of these the ones nobody can
   * tell of. ⚠ Nobody while an answer is lost: only this batch can send there without sending twice.
   */
  get rewritable(): readonly Tag[] {
    if (this.running || this.rows.some((row) => row.state === "lost")) return [];
    const of = (...states: TagState[]): Tag[] => this.rows.filter((row) => states.includes(row.state)).map((row) => sessionTag(row.to));
    const missed = [...of("failed", "gone"), ...this.empty];
    return missed.length > 0 ? missed : of("unsure");
  }

  run(): Promise<void> {
    return this.start(this.rows.filter((row) => row.state === "sending"));
  }

  /** Only where it did not go. `now`: how that session is written to by now, null where it is not. */
  retry(now: (to: Named) => Receiver | null): Promise<void> {
    if (this.work) return this.work;
    const rows = this.rows.filter((row) => AGAIN.includes(row.state)).map((row): TagRow => {
      const { key, to: before, state } = row;
      const to = now(before);
      // ⚠ The way it went the first time, whatever the session takes now: only there can it be told whether it arrived.
      // A prompt goes by its chat. A note goes by the tmux id, which can be another session's: then nobody can tell.
      if (state === "lost") return before.ai || to ? { key, to: before, state: "sending" } : { ...row, away: true };
      return to ? { key, to, state: "sending" } : { key, to: before, state: "gone" };
    });
    for (const row of rows) this.put(row);
    return this.start(rows.filter((row) => row.state === "sending"));
  }

  private start(rows: readonly TagRow[]): Promise<void> {
    if (this.work) return this.work;
    if (rows.length === 0) return Promise.resolve();
    this.running = true;
    const left = [...rows];
    const next = async (): Promise<void> => {
      for (let row = left.shift(); row; row = left.shift()) this.put({ key: row.key, to: row.to, ...(await this.one(row)) });
    };
    this.work = Promise.all(Array.from({ length: Math.min(AT_ONCE, rows.length) }, next)).then(() => {
      this.work = null;
      this.running = false;
    });
    return this.work;
  }

  private async one({ key, to }: TagRow): Promise<Ended> {
    const before = this.lost.get(key);
    const requestId = before ?? crypto.randomUUID();
    const ended = await (to.ai ? this.prompt(to.ai, requestId, !!before) : this.leave(noteRefOf(to), requestId, !!before));
    if (ended.state === "lost") this.lost.set(key, requestId);
    // A note's number stays past a refusal: its first try can still be on its way, and no refusal uses a number up.
    else if (to.ai || !before) this.lost.delete(key);
    return ended;
  }

  private async prompt(chat: string, requestId: string, again: boolean): Promise<Ended> {
    try {
      const reply = await this.api.send(chat, this.text, requestId);
      // Stored: that session's own chat says what becomes of it.
      if (reply.outgoing) return { state: "sent" };
      const result = await receipt(reply.dispatch, () => true);
      if (result === "done") return { state: "sent" };
      return result === "uncertain" ? { state: "unsure" } : { state: "failed", result };
    } catch (cause) {
      const result = failure(cause);
      // The server has this number already: the first try arrived, and only its answer was lost.
      if (result === "duplicate") return { state: "sent" };
      if (result === "uncertain") return { state: "lost" };
      // ⚠ Only the send itself looks for the number. What is refused on the way there (signed out, too many calls) says
      // nothing of the first try, which keeps its number.
      return { state: again && !codeOf(cause).startsWith("CONVERSATION_") ? "lost" : "failed", cause, result };
    }
  }

  private async leave(ref: NoteSessionRef, requestId: string, again: boolean): Promise<Ended> {
    try {
      await this.api.note(ref, this.text, requestId);
      return { state: "sent" };
    } catch (cause) {
      const code = codeOf(cause);
      if (code === "NOTE_DUPLICATE") return { state: "sent" };
      if (code === "VALIDATION_ERROR") return again ? { state: "unsure" } : this.leaveUnnumbered(ref);
      if (failure(cause) === "uncertain") return { state: "lost" };
      // ⚠ As a prompt's: only the notes' own refusal comes after the number was looked for.
      return { state: again && !code.startsWith("NOTE_") ? "lost" : "failed", cause };
    }
  }

  /** To a server that knows no numbers: one whose answer is lost there can never be told from one that did not arrive. */
  private async leaveUnnumbered(ref: NoteSessionRef): Promise<Ended> {
    try {
      await this.api.note(ref, this.text);
      return { state: "sent" };
    } catch (cause) {
      return failure(cause) === "uncertain" ? { state: "unsure" } : { state: "failed", cause };
    }
  }

  private put(row: TagRow): void {
    this.rows = this.rows.map((one) => (one.key === row.key ? row : one));
  }
}

/** A refusal by the server, with its code. */
export const codeOf = (cause: unknown): string => (cause instanceof ApiError ? cause.code : "");
