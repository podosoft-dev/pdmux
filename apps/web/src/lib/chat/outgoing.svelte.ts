/**
 * What this browser knows about the prompts on their way that the last read does not say yet: one the server has just
 * stored, one it was just told to drop, and the words of one that had no empty box to return to, or of which nobody knows
 * whether it was withdrawn.
 *
 * ⚠ READS AND ANSWERS PASS EACH OTHER. A read asked before the answer to a send does not have that prompt, and one asked
 * before a removal still has it. So what was answered holds against every read asked before it, and the server's list
 * rules from the first read asked after.
 */
import type { Outgoing, OutgoingState } from "#lib/conversations/model.js";

/** `local`: only this browser has it, the server has it no more. */
export type OutgoingRow = Omit<Outgoing, "state"> & { chatId: string; state: OutgoingState | "withdrawn"; local?: true };

interface Mark {
  added: ReadonlySet<string>;
  doubted: ReadonlySet<string>;
}

export class OutgoingLedger {
  /** Stored by the server and not yet in a list it gave. */
  private added = $state.raw<readonly OutgoingRow[]>([]);
  private held = $state.raw<readonly OutgoingRow[]>([]);
  /** Withdrawn, with the answer lost. */
  private doubts: readonly OutgoingRow[] = [];
  private gone = $state.raw<ReadonlySet<string>>(new Set());
  /** Ids a list had: from then on the lists say what becomes of them, also when a send's answer comes later. */
  private readonly listed = new Set<string>();

  add(chatId: string, one: Outgoing): void {
    if (!this.listed.has(one.id)) this.added = [...this.added, { ...one, chatId }];
  }

  /** The server dropped it. An id is never used again, so no later read can bring it back. */
  remove(id: string): void {
    this.gone = new Set([...this.gone, id]);
    this.added = this.added.filter((row) => row.id !== id);
    this.held = this.held.filter((row) => row.id !== id);
  }

  /** Keeps the words of one that the server has no more on screen. */
  hold(row: OutgoingRow, state: "withdrawn" | "uncertain"): void {
    this.held = [...this.held, { ...row, id: `${state}:${row.id}`, state, code: null, local: true }];
  }

  doubt(row: OutgoingRow): void {
    if (!this.doubts.some((one) => one.id === row.id)) this.doubts = [...this.doubts, row];
  }

  /** Taken as a read is asked: what was answered before it. */
  mark(chatId: string): Mark {
    const ids = (rows: readonly OutgoingRow[]) => new Set(rows.filter((row) => row.chatId === chatId).map((row) => row.id));
    return { added: ids(this.added), doubted: ids(this.doubts) };
  }

  /** That read came back with `list`. */
  settle(chatId: string, mark: Mark, list: readonly Outgoing[]): void {
    for (const one of list) this.listed.add(one.id);
    const rest = this.added.filter((row) => row.chatId !== chatId || (!mark.added.has(row.id) && !this.listed.has(row.id)));
    if (rest.length !== this.added.length) this.added = rest;
    for (const row of this.doubts.filter((one) => mark.doubted.has(one.id))) {
      this.doubts = this.doubts.filter((one) => one !== row);
      // ⚠ NOT "WITHDRAWN": it may have been delivered in between, so nothing here offers to send it again.
      if (!list.some((one) => one.id === row.id)) this.hold(row, "uncertain");
    }
  }

  /** What to show for a chat whose last read had `list`, oldest first. */
  rows(chatId: string, list: readonly Outgoing[]): OutgoingRow[] {
    const rows: OutgoingRow[] = [
      ...list.filter((one) => !this.gone.has(one.id)).map((one) => ({ ...one, chatId })),
      ...this.added.filter((row) => row.chatId === chatId && !list.some((one) => one.id === row.id)),
    ];
    // The words that only this browser has stay where they were: a person has just pressed something there.
    for (const row of this.held) {
      if (row.chatId !== chatId) continue;
      const next = rows.findIndex((one) => one.createdAt > row.createdAt);
      rows.splice(next < 0 ? rows.length : next, 0, row);
    }
    return rows;
  }
}
