import { randomUUID } from "node:crypto";
import type { PersonalNotice, PersonalNoticePage } from "@pdmux/core";
import { mayAnswerApproval, type ApprovalReader } from "../workflows/approval-access";

/** What a new feed item becomes besides a feed item: the event stream today, a phone's push channel later. */
export interface PersonalChannel {
  deliver(scopeId: string, item: PersonalNotice): void;
}

/**
 * Who may read an item, when not every member of the scope may: an approval goes to the people
 * who may answer it (`mayAnswerApproval`). Kept beside the item, never sent with it.
 */
export interface PersonalAudience {
  approvalOwnerId: string;
}

/** A feed item before the feed gives it its place; `id` and `at` are kept when given (a relayed item). */
export type PersonalNoticeInput = Omit<PersonalNotice, "id" | "at"> & { id?: string; at?: string; audience?: PersonalAudience };

export interface PersonalFeedOptions {
  /** Newest items kept per scope. */
  max?: number;
  /** How long an item is kept. */
  maxAgeMs?: number;
  now?: () => number;
  /** This process's cursor prefix; a cursor from another process (or none) starts from now. */
  epoch?: string;
}

interface Entry {
  seq: number;
  item: PersonalNotice;
  audience: PersonalAudience | null;
  addedAt: number;
}

export const PERSONAL_FEED_MAX = 200;
export const PERSONAL_FEED_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * The feed every client reads (`GET /notifications`): a bounded list per organization scope,
 * newest `max` items within `maxAgeMs`, kept in this process's memory and nowhere else.
 *
 * ⚠ NOTHING IS PERSISTED, ON PURPOSE. A client reads it while it is open and starts from now
 * (no cursor, or a cursor from a process that has since restarted, gives no items and the
 * current cursor), so a restart costs the notices of the moments it was down and never
 * replays a day of them. A phone's push channel needs it persisted; that is the plan in
 * `docs/NOTIFICATIONS.md` §Phones, not this.
 *
 * The API runs as one process per database (the agent sockets are in its memory, and so is
 * `SessionNotices`), so the process that hears a heartbeat is the one a client reads from.
 */
export class PersonalFeed {
  private readonly scopes = new Map<string, Entry[]>();
  private readonly channels = new Set<PersonalChannel>();
  private seq = 0;
  private readonly max: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;
  readonly epoch: string;

  constructor(options: PersonalFeedOptions = {}) {
    this.max = options.max ?? PERSONAL_FEED_MAX;
    this.maxAgeMs = options.maxAgeMs ?? PERSONAL_FEED_MAX_AGE_MS;
    this.now = options.now ?? Date.now;
    this.epoch = options.epoch ?? randomUUID().slice(0, 8);
  }

  /** The seam for delivery channels: each new item is handed to every channel. Returns the way to stop. */
  addChannel(channel: PersonalChannel): () => void {
    this.channels.add(channel);
    return () => this.channels.delete(channel);
  }

  get cursor(): string {
    return `${this.epoch}.${this.seq}`;
  }

  /** Adds an item; null when the scope already has one with that id (a relayed item that came twice). */
  add(scopeId: string, input: PersonalNoticeInput): PersonalNotice | null {
    const now = this.now();
    const entries = this.prune(scopeId, now);
    if (input.id && entries.some((entry) => entry.item.id === input.id)) return null;
    const { audience, ...rest } = input;
    const item: PersonalNotice = { ...rest, id: input.id ?? randomUUID(), at: input.at ?? new Date(now).toISOString() };
    this.seq += 1;
    entries.push({ seq: this.seq, item, audience: audience ?? null, addedAt: now });
    if (entries.length > this.max) entries.splice(0, entries.length - this.max);
    this.scopes.set(scopeId, entries);
    for (const channel of this.channels) {
      try {
        channel.deliver(scopeId, item);
      } catch {
        // A channel never stops the feed or another channel.
      }
    }
    return item;
  }

  /**
   * Items of `scopeId` after `after` that `reader` may see, oldest first. No cursor, or one this
   * process did not give out: none, and the current cursor. Without a reader, only the items
   * every member may see.
   */
  page(scopeId: string, after?: string | null, reader?: ApprovalReader): PersonalNoticePage {
    const cursor = this.cursor;
    const since = this.position(after);
    if (since === null) return { items: [], cursor };
    const visible = (entry: Entry): boolean => !entry.audience || (reader !== undefined && mayAnswerApproval(entry.audience.approvalOwnerId, reader));
    const items = this.prune(scopeId, this.now()).filter((entry) => entry.seq > since && visible(entry)).map((entry) => entry.item);
    return { items, cursor };
  }

  /** The sequence number in a cursor this process gave out, else null. */
  private position(after: string | null | undefined): number | null {
    if (!after) return null;
    const dot = after.indexOf(".");
    if (dot < 0 || after.slice(0, dot) !== this.epoch) return null;
    const seq = Number(after.slice(dot + 1));
    if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.seq) return null;
    return seq;
  }

  private prune(scopeId: string, now: number): Entry[] {
    const entries = this.scopes.get(scopeId) ?? [];
    const kept = entries.filter((entry) => now - entry.addedAt <= this.maxAgeMs);
    if (kept.length === 0) this.scopes.delete(scopeId);
    else if (kept.length !== entries.length) this.scopes.set(scopeId, kept);
    return kept;
  }
}
