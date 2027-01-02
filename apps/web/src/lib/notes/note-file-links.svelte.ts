/**
 * Which paths in the notes on screen are files, asked of the host of whoever wrote them (`note-writer.ts`) through the
 * terminals' own resolver.
 *
 * ⚠ THE SAME BUDGET AS THE TERMINALS'. Only notes on screen ask, paths of one session go together, one request of a
 * session is on its way at a time, and an answer is kept. A question that got no answer is not a "no": it is asked
 * again later, a few times, while its note stays on screen.
 *
 * ⚠ NOTES ARE WRITTEN BY ANYBODY, so what they can have a reader ask is bounded: per note (`askedPaths`), per minute
 * over all of them, and in the length of one request. An answer on screen is never dropped for room: it would be asked
 * for again at once, for as long as the note is there.
 */
import { SvelteMap } from "svelte/reactivity";
import type { TerminalSlot } from "@pdmux/core";
import { FS_RESOLVE_CAPS } from "@pdmux/protocol";
import type { FileLinkAnswer } from "@pdmux/ui";
import type { HostView } from "#lib/dashboard/types.js";
import { noteWriter } from "./note-writer";
import type { Note } from "./types";

/** Notes that pass by while the person scrolls ask nothing. */
export const NOTE_LINK_REST_MS = 150;
export const NOTE_LINK_KEEP_MS = 5 * 60_000;
/** A file the session is about to write is not there for a moment. */
export const NOTE_LINK_MISS_MS = 60_000;
export const NOTE_LINK_RETRY_MS = 30_000;
/** Requests of all notes together in any minute: a quarter of what the route gives one person, as the terminals ask there too. */
export const NOTE_LINK_PER_MINUTE = 60;
const MINUTE_MS = 60_000;
/** The paths of one request as its address carries them: a letter outside ASCII takes nine characters. The longest path fits alone. */
export const NOTE_LINK_QUERY_MAX = 6_000;
const TRIES = 3;
const KEPT_MAX = 512;

export interface NoteResolver {
  resolve: (slot: TerminalSlot, paths: string[]) => Promise<(FileLinkAnswer | null)[]>;
  supports: (hostId: string) => boolean;
}

interface Session {
  slot: TerminalSlot;
  /** How many notes on screen hold each path. */
  paths: Map<string, number>;
  asking: boolean;
  /** Questions in a row without an answer, and when to try again. */
  failed: number;
  retryAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const keyOf = (slot: TerminalSlot): string => `${slot.id}\n${slot.hostId}\n${slot.sessionId ?? slot.tmuxId}`;

/** As many of the paths as one request takes, at least one. */
function batchOf(paths: readonly string[]): string[] {
  const batch: string[] = [];
  let length = 0;
  for (const path of paths.slice(0, FS_RESOLVE_CAPS.maxPaths)) {
    length += new URLSearchParams([["path", path]]).toString().length + 1;
    if (batch.length > 0 && length > NOTE_LINK_QUERY_MAX) break;
    batch.push(path);
  }
  return batch;
}

export class NoteFileLinks {
  readonly #resolver: NoteResolver;
  readonly #hostOf: (hostId: string) => HostView | null | undefined;
  readonly #answers = new SvelteMap<string, { file: FileLinkAnswer | null; at: number }>();
  readonly #sessions = new Map<string, Session>();
  /** When each request of the last minute went out, oldest first. */
  #sent: number[] = [];

  constructor(resolver: NoteResolver, hostOf: (hostId: string) => HostView | null | undefined) {
    this.#resolver = resolver;
    this.#hostOf = hostOf;
  }

  /** Whether links of this host are worth anything now: not while it is away or its agent cannot answer. */
  reachable(hostId: string): boolean {
    return this.#hostOf(hostId)?.online !== false && this.#resolver.supports(hostId);
  }

  /** Whose files the note's paths are, by what its host runs now. */
  writer(note: Pick<Note, "from" | "to" | "createdAt">): TerminalSlot | null {
    return noteWriter(note, (hostId) => this.#hostOf(hostId)?.sessions);
  }

  /** The file a path is; null: none; undefined: not known. */
  answer(slot: TerminalSlot, path: string): FileLinkAnswer | null | undefined {
    return this.#answers.get(`${keyOf(slot)}\n${path}`)?.file;
  }

  /** A note with these paths is on screen. Call what comes back when it is not any more. */
  want(slot: TerminalSlot, paths: readonly string[]): () => void {
    const key = keyOf(slot);
    let found = this.#sessions.get(key);
    if (!found) this.#sessions.set(key, (found = { slot, paths: new Map(), asking: false, failed: 0, retryAt: 0, timer: null }));
    const session = found;
    const own = [...new Set(paths)];
    for (const path of own) session.paths.set(path, (session.paths.get(path) ?? 0) + 1);
    if (session.failed >= TRIES && Date.now() >= session.retryAt) session.failed = 0;
    this.#later(session);
    return () => {
      for (const path of own) {
        const left = (session.paths.get(path) ?? 1) - 1;
        if (left > 0) session.paths.set(path, left);
        else session.paths.delete(path);
      }
      if (session.paths.size > 0 || session.timer === null) return;
      clearTimeout(session.timer);
      session.timer = null;
    };
  }

  #later(session: Session): void {
    if (session.timer !== null || session.asking || session.failed >= TRIES) return;
    session.timer = setTimeout(() => {
      session.timer = null;
      void this.#ask(session);
    }, Math.max(NOTE_LINK_REST_MS, session.retryAt - Date.now(), this.#wait()));
  }

  /** How long until the minute has room for one more request. */
  #wait(): number {
    const now = Date.now();
    this.#sent = this.#sent.filter((at) => at > now - MINUTE_MS);
    return this.#sent.length < NOTE_LINK_PER_MINUTE ? 0 : this.#sent[0]! + MINUTE_MS - now;
  }

  #unknown(session: Session): string[] {
    const key = keyOf(session.slot);
    return [...session.paths.keys()].filter((path) => {
      const kept = this.#answers.get(`${key}\n${path}`);
      return !kept || Date.now() - kept.at > (kept.file === null ? NOTE_LINK_MISS_MS : NOTE_LINK_KEEP_MS);
    });
  }

  async #ask(session: Session): Promise<void> {
    session.asking = true;
    const key = keyOf(session.slot);
    let full = false;
    try {
      for (let paths = this.#unknown(session); paths.length > 0; paths = this.#unknown(session)) {
        if (!this.reachable(session.slot.hostId)) return;
        if (this.#wait() > 0) {
          full = true;
          return;
        }
        const batch = batchOf(paths);
        this.#sent.push(Date.now());
        const files = await this.#resolver.resolve(session.slot, batch);
        batch.forEach((path, index) => this.#keep(`${key}\n${path}`, files[index] ?? null));
        session.failed = 0;
        session.retryAt = 0;
      }
    } catch {
      session.failed += 1;
      session.retryAt = Date.now() + NOTE_LINK_RETRY_MS;
    } finally {
      session.asking = false;
      if ((session.failed > 0 || full) && session.paths.size > 0) this.#later(session);
    }
  }

  #keep(key: string, file: FileLinkAnswer | null): void {
    this.#answers.delete(key);
    this.#answers.set(key, { file, at: Date.now() });
    for (const oldest of this.#answers.keys()) {
      if (this.#answers.size <= KEPT_MAX) break;
      if (!this.#onScreen(oldest)) this.#answers.delete(oldest);
    }
  }

  #onScreen(key: string): boolean {
    // A path is of one line, so the last line of the key is the path.
    const at = key.lastIndexOf("\n");
    return this.#sessions.get(key.slice(0, at))?.paths.has(key.slice(at + 1)) ?? false;
  }
}
