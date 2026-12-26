import { conversationsApi } from "#lib/conversations/api.js";
import { failure, receipt, type Result } from "#lib/conversations/dispatch.js";
import type { Answer, Dispatch } from "#lib/conversations/model.js";
import { notesApi } from "#lib/notes/api.js";
import type { NoteSessionRef } from "#lib/notes/types.js";
import type { ChatDraft } from "./chat-panel.svelte";

export type Destination = "ai" | "note";

export interface ComposerCalls {
  send(id: string, text: string): Promise<{ dispatch: Dispatch }>;
  answer(id: string, answer: Answer): Promise<{ dispatch: Dispatch }>;
  note(ref: NoteSessionRef, text: string): Promise<unknown>;
}

/** What came of the last thing sent to the AI. `after` is the newest message on screen when it was pressed. */
export interface AiOutcome {
  result: Result;
  after: string | undefined;
}

const calls: ComposerCalls = { send: conversationsApi.send, answer: conversationsApi.answer, note: notesApi.send };

/**
 * What one session's box holds: the draft, the send that is on its way and what came of it.
 *
 * ⚠ IT OUTLIVES THE COMPONENT (`ChatPanel.composers`, by `chatKey`). Turning the panel away and back while
 * a send is on its way must neither send again nor lose the outcome.
 */
export class ComposerState {
  text = $state("");
  /** What was in the box as its session ended: to read and to copy, never to send. */
  left = $state("");
  /** Null until the person chose or wrote: the screen's default then. */
  to = $state<Destination | null>(null);
  busy = $state<Destination | null>(null);
  outcome = $state.raw<AiOutcome | null>(null);
  /** Why a note was refused, in the person's language. */
  noteError = $state("");
  /** The question that was answered: it takes no second answer while the report still shows it. */
  answered = $state("");
  /** Counts the attempts that ended and, of those, the ones that went: a screen reads again on a change. */
  ended = $state(0);
  delivered = $state(0);
  /** What `forget` took besides the text, for a session that runs on after all. */
  private before: Pick<ComposerState, "to" | "outcome" | "answered"> | null = null;

  constructor(
    private readonly drafts: Map<string, ChatDraft>,
    private readonly key: string,
    private readonly api: ComposerCalls = calls,
  ) {
    const draft = drafts.get(key);
    this.text = draft?.text ?? "";
    this.to = draft?.to ?? null;
  }

  /** `shown` is the destination on screen: writing keeps it, so it never changes under the words. */
  write(text: string, shown: Destination): void {
    this.text = text;
    this.left = "";
    if (text) this.to ??= shown;
    this.noteError = "";
    if (!this.uncertain) this.outcome = null;
    this.keep();
  }

  choose(to: Destination): void {
    this.to = to;
    this.noteError = "";
    this.keep();
  }

  /** The person looked at the terminal after a delivery nobody can vouch for. */
  reviewed(): void {
    this.outcome = null;
  }

  /** The session is over. Its tmux id is used again, and the next session must not find these words. */
  forget(): void {
    // ⚠ ONLY ITS OWN: kept past the end, it is forgotten once more on screen, and the id's draft is the next session's then.
    if (this.text || this.to) this.drafts.delete(this.key);
    if (this.text) this.left = this.text;
    this.before = {
      to: this.to ?? this.before?.to ?? null,
      outcome: this.outcome ?? this.before?.outcome ?? null,
      answered: this.answered || (this.before?.answered ?? ""),
    };
    this.text = "";
    this.to = null;
    this.outcome = null;
    this.noteError = "";
    this.answered = "";
  }

  /** The session runs on: it was only missing from a report. What came meanwhile stays, the rest is there again. */
  back(): void {
    const { before } = this;
    if (!before) return;
    this.before = null;
    if (this.text || !this.left) this.to ??= before.to;
    else [this.text, this.to] = [this.left, before.to];
    this.left = "";
    // ⚠ A delivery nobody can vouch for holds the next one still.
    this.outcome ??= before.outcome;
    this.answered ||= before.answered;
    this.keep();
  }

  get uncertain(): boolean {
    return this.outcome?.result === "uncertain";
  }

  async sendAi(chatId: string, after: string | undefined): Promise<void> {
    const text = this.text;
    await this.typed(after, () => this.api.send(chatId, text), () => this.sent(text));
  }

  async sendAnswer(chatId: string, answer: Answer, after: string | undefined): Promise<void> {
    if (this.answered === answer.askId) return;
    await this.typed(after, () => this.api.answer(chatId, answer), () => {
      this.answered = answer.askId;
    });
  }

  async sendNote(ref: NoteSessionRef, refusal: (cause: unknown) => string): Promise<void> {
    if (this.busy) return;
    const text = this.text;
    this.busy = "note";
    this.noteError = "";
    try {
      await this.api.note(ref, text);
      this.sent(text);
      this.delivered += 1;
    } catch (cause) {
      this.noteError = refusal(cause);
    } finally {
      this.busy = null;
      this.ended += 1;
    }
  }

  private async typed(after: string | undefined, call: () => Promise<{ dispatch: Dispatch }>, done: () => void): Promise<void> {
    if (this.busy || this.uncertain) return;
    this.busy = "ai";
    this.outcome = null;
    let result: Result;
    try {
      // Followed to its end even with the screen gone: the outcome is kept here.
      result = await receipt((await call()).dispatch, () => true);
    } catch (cause) {
      result = failure(cause);
    }
    if (result === "done") {
      done();
      this.delivered += 1;
    }
    this.outcome = { result, after };
    this.busy = null;
    this.ended += 1;
  }

  /** The box is emptied of what went, and only of that. */
  private sent(text: string): void {
    if (this.left === text) this.left = "";
    if (this.text !== text) return;
    this.text = "";
    this.keep();
  }

  private keep(): void {
    if (this.text || this.to) this.drafts.set(this.key, { text: this.text, to: this.to });
    else this.drafts.delete(this.key);
  }
}
