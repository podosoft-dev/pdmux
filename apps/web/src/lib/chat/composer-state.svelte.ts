import { ApiError } from "@podosoft/podokit-api-client";
import { conversationsApi } from "#lib/conversations/api.js";
import { failure, receipt, type Result } from "#lib/conversations/dispatch.js";
import type { Answer, Dispatch, Outgoing } from "#lib/conversations/model.js";
import { notesApi } from "#lib/notes/api.js";
import type { NoteSessionRef } from "#lib/notes/types.js";
import type { ChatDraft } from "./chat-panel.svelte";
import { OutgoingLedger, type OutgoingRow } from "./outgoing.svelte";
import { isTaken, resolve, sessionTag, tagKey, takes, type Known, type Tag } from "./tag-model";
import { TagBatch, type TagCalls } from "./tag-send.svelte";

export type Destination = "ai" | "note";

export interface ComposerCalls {
  send(id: string, text: string, requestId: string): Promise<{ dispatch: Dispatch; outgoing?: Outgoing }>;
  remove(id: string, outgoingId: string, expect?: "waiting"): Promise<unknown>;
  answer(id: string, answer: Answer): Promise<{ dispatch: Dispatch }>;
  note(ref: NoteSessionRef, text: string): Promise<unknown>;
}

/** What came of the last thing sent to the AI. `after` is the newest message on screen when it was pressed. */
export interface AiOutcome {
  result: Result;
  after: string | undefined;
  /** Why the server refused the request itself, where it said so. */
  code?: string;
}

interface LostSend {
  chatId: string;
  /** The server held prompts for that AI as it was sent. */
  held: boolean;
  requestId: string;
  text: string;
  outcome: AiOutcome;
}

const calls: ComposerCalls = { send: conversationsApi.send, remove: conversationsApi.removeOutgoing, answer: conversationsApi.answer, note: notesApi.send };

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
  /** `tags`: who receives is being asked. */
  busy = $state<Destination | "tags" | null>(null);
  /** Who the words are for instead of this session; none while there is no tag. */
  tags = $state.raw<readonly Tag[]>([]);
  /** Why nothing went to the tags: who receives could not be read, or nobody does. */
  tagProblem = $state<"unread" | "nobody" | null>(null);
  /** What was sent to tags, oldest first, until the person puts it away. */
  batches = $state.raw<readonly TagBatch[]>([]);
  outcome = $state.raw<AiOutcome | null>(null);
  /** Why a note was refused, in the person's language. */
  noteError = $state("");
  /** The question that was answered: it takes no second answer while the report still shows it. */
  answered = $state("");
  /** Counts the attempts that ended and, of those, the ones that went: a screen reads again on a change. */
  ended = $state(0);
  delivered = $state(0);
  /** The prompts this box sent or took back since the thread read them. */
  readonly ledger = new OutgoingLedger();
  /** The prompts a withdrawal or a removal is on its way for. */
  removing = $state.raw<ReadonlySet<string>>(new Set());
  /** Why one is still there: it is being delivered by now, or the call failed. */
  problems = $state.raw<ReadonlyMap<string, "tooLate" | "withdraw" | "remove">>(new Map());
  /** Counts the prompts the server took to hold. */
  stored = $state(0);
  /** The prompt whose answer was lost. ⚠ It outlives `reviewed`: one that waits is in no terminal to be seen there. */
  private lost: LostSend | null = null;
  /** What `forget` took besides the text, for a session that runs on after all. */
  private before: (Pick<ComposerState, "to" | "outcome" | "answered" | "tags"> & { lost: LostSend | null }) | null = null;

  constructor(
    private readonly drafts: Map<string, ChatDraft>,
    private readonly key: string,
    private readonly api: ComposerCalls = calls,
    private readonly tagCalls?: TagCalls,
  ) {
    const draft = drafts.get(key);
    this.text = draft?.text ?? "";
    this.to = draft?.to ?? null;
    this.tags = draft?.tags ?? [];
  }

  /** `shown` is the destination on screen: writing keeps it, so it never changes under the words. */
  write(text: string, shown: Destination): void {
    this.text = text;
    this.left = "";
    if (text) this.to ??= shown;
    this.noteError = "";
    this.tagProblem = null;
    if (!this.uncertain) this.outcome = null;
    this.keep();
  }

  choose(to: Destination): void {
    this.to = to;
    this.noteError = "";
    this.keep();
  }

  /** What is on its way to tags, or did not go everywhere. */
  private get open(): readonly TagBatch[] {
    return this.batches.filter((one) => one.running || one.failed > 0);
  }

  /** Something of the person's is in it after the session ended. */
  get keeps(): boolean {
    return !!this.left || this.open.length > 0;
  }

  tag(tag: Tag): void {
    if (!isTaken(this.tags, tag)) this.tags = [...this.tags, tag];
    this.tagProblem = null;
    this.keep();
  }

  untag(tag: Tag): void {
    this.tags = this.tags.filter((one) => tagKey(one) !== tagKey(tag));
    this.tagProblem = null;
    this.keep();
  }

  /**
   * Sends to the tags, and to nobody else. `look` reads who can receive at this moment: a whole host is whoever it has now.
   * Resolves once the words are on their way; `batches` says what comes of them.
   */
  async sendTagged(look: () => Promise<Known>): Promise<void> {
    if (this.busy || this.tags.length === 0) return;
    const { text, tags } = this;
    this.busy = "tags";
    this.tagProblem = null;
    try {
      const { to, gone, empty } = resolve(tags, await look());
      // The session ended meanwhile, and its box with it.
      if (this.text !== text || this.tags !== tags) return;
      if (to.length === 0) this.tagProblem = "nobody";
      else if (takes(text, to)) {
        const batch = new TagBatch(text, to, gone, this.tagCalls, empty);
        // What did not go everywhere stays until the person has done something about it.
        this.batches = [...this.open, batch];
        this.text = "";
        this.tags = [];
        this.keep();
        this.follow(batch.run());
      }
    } catch {
      this.tagProblem = "unread";
    } finally {
      this.busy = null;
    }
  }

  /** Sends one of them again, only where it did not go. */
  async retryTagged(batch: TagBatch, look: () => Promise<Known>): Promise<void> {
    if (batch.running || this.busy) return;
    this.busy = "tags";
    this.tagProblem = null;
    try {
      const known = await look();
      this.follow(batch.retry((to) => resolve([sessionTag(to)], known).to[0] ?? null));
    } catch {
      this.tagProblem = "unread";
    } finally {
      this.busy = null;
    }
  }

  dismiss(batch: TagBatch): void {
    this.batches = this.batches.filter((one) => one !== batch);
  }

  /** Moves the words of one into an empty box, for the sessions alone that did not get them. */
  rewrite(batch: TagBatch): void {
    if (this.text || this.tags.length > 0 || this.busy || this.before || !batch.movable) return;
    this.text = batch.text;
    this.tags = [...batch.rows.filter((row) => row.state === "failed" || row.state === "gone").map((row) => sessionTag(row.to)), ...batch.empty];
    this.left = "";
    this.tagProblem = null;
    this.dismiss(batch);
    this.keep();
  }

  /** One of them can be this very session: its thread is read again. */
  private follow(run: Promise<void>): void {
    void run.then(() => (this.ended += 1));
  }

  /** The person looked at the terminal after a delivery nobody can vouch for. */
  reviewed(): void {
    this.outcome = null;
  }

  /** The session is over. Its tmux id is used again, and the next session must not find these words. */
  forget(): void {
    // ⚠ ONLY ITS OWN: kept past the end, it is forgotten once more on screen, and the id's draft is the next session's then.
    if (this.text || this.to || this.tags.length > 0) this.drafts.delete(this.key);
    if (this.text) this.left = this.text;
    this.before = {
      to: this.to ?? this.before?.to ?? null,
      tags: this.tags.length > 0 ? this.tags : (this.before?.tags ?? []),
      outcome: this.outcome ?? this.before?.outcome ?? null,
      answered: this.answered || (this.before?.answered ?? ""),
      lost: this.lost ?? this.before?.lost ?? null,
    };
    this.lost = null;
    this.text = "";
    this.to = null;
    this.tags = [];
    this.tagProblem = null;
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
    if (this.tags.length === 0) this.tags = before.tags;
    this.left = "";
    // ⚠ A delivery nobody can vouch for holds the next one still.
    this.outcome ??= before.outcome;
    this.answered ||= before.answered;
    this.lost ??= before.lost;
    this.keep();
  }

  get uncertain(): boolean {
    return this.outcome?.result === "uncertain";
  }

  /** `holds`: the server holds prompts for this AI. */
  async sendAi(chatId: string, after: string | undefined, holds = false): Promise<void> {
    const { text, lost } = this;
    // ⚠ THE SAME WORDS ARE THE SAME REQUEST while nobody knows what became of the first one: the server refuses it where it
    // holds that one. What counts is how the first one went: the AI may have stopped taking prompts since.
    const again = lost?.held && lost.outcome.result === "uncertain" && lost.chatId === chatId && lost.text === text;
    const requestId = again ? lost.requestId : crypto.randomUUID();
    await this.typed(after, () => this.api.send(chatId, text, requestId), () => this.sent(text), {
      stored: (outgoing) => {
        this.ledger.add(chatId, outgoing);
        this.stored += 1;
      },
      over: (outcome) => {
        // A duplicate of a lost one: the server had it, so it is looked for still, and the next press is a new request.
        const open = outcome && (outcome.result === "uncertain" || (again && outcome.result === "duplicate"));
        this.lost = open ? { chatId, held: again || holds, requestId, text, outcome } : null;
      },
    });
  }

  /** The server has the prompt whose answer was lost: it went, and the box must not offer it a second time. */
  found(rows: readonly OutgoingRow[]): void {
    const { lost } = this;
    if (!lost || !rows.some((row) => row.requestId === lost.requestId)) return;
    this.lost = null;
    if (this.outcome === lost.outcome) this.outcome = null;
    this.sent(lost.text);
  }

  /**
   * Takes back one that waits. Its words return to an empty box; over words already there they stay in the thread,
   * to be copied or written again.
   */
  async withdraw(row: OutgoingRow): Promise<void> {
    if (!(await this.takeBack(row, "withdraw"))) return;
    this.ledger.remove(row.id);
    if (!row.text) return;
    // ⚠ Not into the box of a session that is over: its id's draft is the next session's.
    if (!this.text && !this.before) this.restore(row.text);
    else this.ledger.hold(row, "withdrawn");
  }

  /** Removes one that is over. */
  async discard(row: OutgoingRow): Promise<void> {
    if (row.local || (await this.takeBack(row, "remove"))) this.ledger.remove(row.id);
  }

  /** Moves the words of one that did not go into an empty box, never over others. */
  async reuse(row: OutgoingRow): Promise<void> {
    if (this.text || this.busy || this.before) return;
    this.restore(row.text);
    await this.discard(row);
  }

  /** True once the server has it no more. */
  private async takeBack(row: OutgoingRow, what: "withdraw" | "remove"): Promise<boolean> {
    if (this.removing.has(row.id)) return false;
    this.removing = new Set([...this.removing, row.id]);
    this.problems = new Map([...this.problems].filter(([id]) => id !== row.id));
    try {
      await this.api.remove(row.chatId, row.id, what === "withdraw" ? "waiting" : undefined);
      return true;
    } catch (cause) {
      const status = cause instanceof ApiError ? cause.statusCode : 0;
      // The answer was lost, and the server may have dropped it: the words are kept until a read says.
      if (what === "withdraw" && (status < 400 || status >= 500)) this.ledger.doubt(row);
      // Gone already: reading says what became of it.
      if (status !== 404) this.problems = new Map([...this.problems, [row.id, status === 409 && what === "withdraw" ? "tooLate" : what]]);
      this.ended += 1;
      return false;
    } finally {
      this.removing = new Set([...this.removing].filter((id) => id !== row.id));
    }
  }

  private restore(text: string): void {
    this.text = text;
    this.to = "ai";
    this.left = "";
    this.noteError = "";
    if (!this.uncertain) this.outcome = null;
    this.keep();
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

  private async typed(
    after: string | undefined,
    call: () => Promise<{ dispatch: Dispatch; outgoing?: Outgoing }>,
    done: () => void,
    prompt?: { stored(outgoing: Outgoing): void; over(outcome: AiOutcome | null): void },
  ): Promise<void> {
    if (this.busy || this.uncertain) return;
    this.busy = "ai";
    this.outcome = null;
    /** Null once the server has stored it: the thread says what becomes of it. */
    let result: Result | null = null;
    let code: string | undefined;
    try {
      const reply = await call();
      if (reply.outgoing && prompt) prompt.stored(reply.outgoing);
      // Followed to its end even with the screen gone: the outcome is kept here.
      else result = await receipt(reply.dispatch, () => true);
    } catch (cause) {
      result = failure(cause);
      // A 5xx or no answer says nothing about why.
      if (cause instanceof ApiError && result !== "uncertain") code = cause.code;
    }
    if (result === null || result === "done") {
      done();
      this.delivered += 1;
    }
    this.outcome = result && { result, after, ...(code ? { code } : {}) };
    prompt?.over(this.outcome);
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
    if (this.text || this.to || this.tags.length > 0) this.drafts.set(this.key, { text: this.text, to: this.to, ...(this.tags.length > 0 ? { tags: this.tags } : {}) });
    else this.drafts.delete(this.key);
  }
}
