import { cleanNoteText } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { conversationsApi } from "#lib/conversations/api.js";
import { failure, receipt, type Result } from "#lib/conversations/dispatch.js";
import type { Dispatch, Outgoing } from "#lib/conversations/model.js";
import { notesApi } from "#lib/notes/api.js";
import type { NotePage, NoteSessionRef } from "#lib/notes/types.js";
import { isMyEnd, noteRefOf } from "./model";
import { sessionTag, tagKey, type HostTag, type Named, type Receiver } from "./tag-model";

export interface TagCalls {
  send(chat: string, text: string, requestId: string): Promise<{ dispatch: Dispatch; outgoing?: Outgoing }>;
  note(ref: NoteSessionRef, text: string): Promise<unknown>;
  /** The session's newest notes, to find one whose answer was lost. */
  noted(ref: NoteSessionRef): Promise<Pick<NotePage, "notes" | "next" | "asOf">>;
}

/**
 * `failed`: the server refused it. `lost`: no answer came, and sending again is safe. `unsure`: it was typed and nobody knows
 * whether it arrived, so it is never sent again. `gone`: the session ended or takes nothing.
 */
export type TagState = "sending" | "sent" | "failed" | "lost" | "unsure" | "gone";

export interface TagRow {
  key: string;
  to: Receiver;
  state: TagState;
  /** Why it failed, or why the lost one could not go again: what the call threw, and for a prompt what that means. */
  cause?: unknown;
  result?: Result;
}
type Ended = Pick<TagRow, "state" | "cause" | "result">;

interface Attempt {
  requestId: string;
  /** When its first try began, by both clocks: one may stand still while the computer sleeps, the other can be set. */
  steady: number;
  wall: number;
}

const calls: TagCalls = { send: conversationsApi.send, note: notesApi.send, noted: (ref) => notesApi.session(ref) };
/** So many go at a time: a whole host can be many sessions. */
const AT_ONCE = 4;
/** What the clocks may be wrong by. */
const SLACK_MS = 5_000;

const AGAIN: readonly TagState[] = ["failed", "lost", "gone"];

/**
 * One text on its way to several sessions, each by the way its own chat would send it, and what came of each.
 *
 * ⚠ AGAIN IS NEVER TWICE. A prompt whose answer was lost goes again with its number, which the server takes once. A note has
 * no number: it is looked for among the session's notes first, and where nobody can say, nothing goes.
 */
export class TagBatch {
  rows = $state.raw<readonly TagRow[]>([]);
  running = $state(false);
  private work: Promise<void> | null = null;
  /** The tries nobody knows the end of, by `TagRow.key`. */
  private readonly attempts = new Map<string, Attempt>();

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

  /** Its words can go back into a box. ⚠ Not while an answer is lost: only this batch can send there without sending twice. */
  get movable(): boolean {
    return !this.running && (this.empty.length > 0 || this.rows.some((row) => row.state === "failed" || row.state === "gone")) && !this.rows.some((row) => row.state === "lost");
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
      if (state === "lost") return before.ai || to ? { key, to: before, state: "sending" } : row;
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
      for (let row = left.shift(); row; row = left.shift()) this.put({ ...row, ...(await this.one(row)) });
    };
    this.work = Promise.all(Array.from({ length: Math.min(AT_ONCE, rows.length) }, next)).then(() => {
      this.work = null;
      this.running = false;
    });
    return this.work;
  }

  private async one({ key, to }: TagRow): Promise<Ended> {
    const lost = this.attempts.get(key);
    const attempt = lost ?? { requestId: crypto.randomUUID(), steady: performance.now(), wall: Date.now() };
    this.attempts.set(key, attempt);
    const ended = to.ai ? await this.prompt(to.ai, attempt, lost !== undefined) : await this.leave(to, attempt, lost !== undefined);
    if (ended.state !== "lost") this.attempts.delete(key);
    return ended;
  }

  private async prompt(chat: string, { requestId }: Attempt, again: boolean): Promise<Ended> {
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

  private async leave(to: Receiver, attempt: Attempt, again: boolean): Promise<Ended> {
    const ref = noteRefOf(to);
    if (again) {
      const there = await this.arrived(ref, attempt);
      if (there !== false) return { state: there ? "sent" : "lost" };
    }
    try {
      await this.api.note(ref, this.text);
      return { state: "sent" };
    } catch (cause) {
      if (failure(cause) !== "uncertain") return { state: "failed", cause };
      return { state: (await this.arrived(ref, attempt)) ? "sent" : "lost" };
    }
  }

  /** Whether the session has this note since the first try; null when that cannot be told. */
  private async arrived(ref: NoteSessionRef, { steady, wall }: Attempt): Promise<boolean | null> {
    try {
      const { notes, next, asOf } = await this.api.noted(ref);
      // By the server's clock alone: its time now, less how long ago the first try began.
      const since = Date.parse(asOf) - Math.max(performance.now() - steady, Date.now() - wall) - SLACK_MS;
      const text = cleanNoteText(this.text);
      const fresh = notes.filter((one) => Date.parse(one.createdAt) >= since);
      if (fresh.some((one) => one.direction === "received" && isMyEnd(one.from) && one.text === text)) return true;
      // More came since than one page holds.
      return next !== null && fresh.length === notes.length ? null : false;
    } catch {
      return null;
    }
  }

  private put(row: TagRow): void {
    this.rows = this.rows.map((one) => (one.key === row.key ? row : one));
  }
}

/** A refusal by the server, with its code. */
export const codeOf = (cause: unknown): string => (cause instanceof ApiError ? cause.code : "");
