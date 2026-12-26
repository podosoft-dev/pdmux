import { createHash, randomUUID } from "node:crypto";

import { conversationPlaces, readConversationPart, type ConversationPart } from "@pdmux/core";
import { FS_CHUNK_BYTES, type FsTransferEntry } from "@pdmux/protocol";

import type { AgentFilesService } from "../agents/agent-files.service";
import { AppException } from "../common/app-exception";
import type { WorkflowStep } from "./workflow.entity";

/**
 * The conversation a step's AI had, read from the file its CLI keeps on the host, when a person asks for it.
 *
 * ⚠ THE CALLER NEVER NAMES A FILE. A request has a run, a step and which of its attempts; where the conversation is kept comes from
 * that step's own output, and even that is text a command printed. So it is held to what a conversation's file is: inside the home
 * of the account the agent runs as, a name that ends in `.jsonl`, a plain file, and no link anywhere on the way.
 *
 * ⚠ WHAT IS READ GOES TO THE PERSON WHO ASKED AND NOWHERE ELSE: no row, no log line, no audit record and no live event has any of
 * it, and nothing is kept here between two questions but when they came.
 */

/** How much of the file is read at once: its end, or what is before a part that was read already. */
export const CONVERSATION_BYTES = FS_CHUNK_BYTES;
/**
 * One reader's questions about one step are at least this far apart: each may make the host read and send a whole mebibyte. What is
 * new at the end and what is earlier are two such rows of questions, so that a page that asks for the one by itself never makes the
 * person wait who turns back to the other.
 */
export const CONVERSATION_FLOOR_MS = 2_000;
/** A file that is being written may change between the look at it and the read: it is looked at again this often. */
const LOOKS = 4;
/** A reader who asked nothing for this long has closed the conversation: opening it again is a new reading, and a new audit record. */
const READING_ENDS_MS = 10 * 60_000;
/** The most readings remembered; what is dropped at worst leaves one audit record more. */
const READINGS_MAX = 2_000;

export interface StepConversation extends Partial<ConversationPart> {
  /** Given back as `since`, so that a file that did not change is not read and sent again. */
  version: string;
  /** True when the file is the one `since` names; the conversation is then left out. */
  unchanged?: true;
}

export interface ConversationQuestion {
  /** Who asks; one person's questions about one step count together, whatever they ask with. */
  reader: string;
  step: Pick<WorkflowStep, "id" | "nodeType" | "output" | "status">;
  /** An earlier attempt by its number; null is the one the step is on, or ended with. */
  attempt: number | null;
  /** The host, in the scope its file door was opened for (`AccessDecision.homeScope`). */
  host: { scope: string; id: string };
  since: string | undefined;
  /** The part that ends at this byte of the file, where an earlier answer began (`from`); null is the newest part. */
  before: number | null;
}

interface Reading {
  asking: boolean;
  /** When the last answer was there. */
  at: number;
  audited: boolean;
}

const refusal = {
  none: () => new AppException("CONVERSATION_NONE", "This step does not say where a conversation is kept", 404),
  soon: () => new AppException("CONVERSATION_SOON", "This conversation was asked for a moment ago", 429),
  outside: () => new AppException("CONVERSATION_OUTSIDE_HOME", "The conversation is not inside the home folder of the account the host's agent runs as", 403),
  ending: () => new AppException("CONVERSATION_NOT_JSONL", "The place is not a .jsonl file", 403),
  link: () => new AppException("CONVERSATION_LINK", "The file, or a folder on the way to it, is a link", 403),
  notFile: () => new AppException("CONVERSATION_NOT_FILE", "The place is not a plain file", 403),
  kept: () => new AppException("CONVERSATION_PROTECTED", "The host's agent does not give this file out", 403),
  changed: () => new AppException("CONVERSATION_CHANGED", "The file became shorter, or another one is in its place: no part that was read before ends there", 409),
  gone: () => new AppException("CONVERSATION_MISSING", "The file is not there", 404),
  noHome: () => new AppException("CONVERSATION_NO_HOME", "The host does not say where its home folder is", 409),
  noAnswer: () => new AppException("CONVERSATION_NO_ANSWER", "The host did not answer", 504),
  unread: () => new AppException("CONVERSATION_UNREADABLE", "The host could not read the file", 502),
};

/**
 * A path inside `home`, as the agent takes one; null for any other, and for one that is spelled in another way than plainly. A
 * place that begins with `~/` is in that home: where the server worked it out itself it does not know the home (`agent-run.ts`).
 */
export function insideHome(path: string, home: string): string | null {
  const base = home.replace(/\/+$/, "");
  const from = path.startsWith("~/") ? "~" : base;
  if (!home.startsWith("/") || !path.startsWith(`${from}/`)) return null;
  const inside = path.slice(from.length + 1);
  return inside.split("/").some((part) => part === "" || part === "." || part === "..") ? null : inside;
}

/** The agent's words for a file it does not read (`agent/internal/fs/transfer.go`), as this route's. */
function refusedByAgent(error: unknown): unknown {
  if (!(error instanceof AppException) || !error.code.startsWith("FILES_TRANSFER_")) return error;
  switch (error.code) {
    case "FILES_TRANSFER_LINK": return refusal.link();
    // A folder on the way is something else now, so what was in it is gone.
    case "FILES_TRANSFER_TYPE_CONFLICT": return refusal.gone();
    case "FILES_TRANSFER_PATH": return refusal.notFile();
    case "FILES_TRANSFER_PROTECTED": return refusal.kept();
    case "FILES_TRANSFER_TIMEOUT": return refusal.noAnswer();
    default: return refusal.unread();
  }
}

const NEWLINE = 0x0a;

/**
 * Whether a part that was read of this file can end where `bytes` do: at the end of a line, or inside one that is longer than what is
 * read at once. Anywhere else the file is not the one that part was read from.
 */
async function partEndsThere(bytes: Buffer, offset: number, readAt: (at: number) => Promise<Buffer>): Promise<boolean> {
  if (bytes.at(-1) === NEWLINE) return true;
  const start = bytes.lastIndexOf(NEWLINE) + 1;
  // No line begins in the whole of it.
  if (start === 0 && offset > 0) return true;
  const line = await readAt(offset + start);
  return line.length === CONVERSATION_BYTES && !line.includes(NEWLINE);
}

export class StepConversations {
  private readonly readings = new Map<string, Reading>();

  constructor(
    private readonly files: Pick<AgentFilesService, "list" | "transfer">,
    private readonly now: () => number = Date.now,
  ) {}

  /** How many readings are remembered. */
  get size(): number {
    return this.readings.size;
  }

  /**
   * The conversation, for somebody who may read that host's files: the caller asked that first. `read` is told that a conversation is
   * about to be handed out, once for each reading of its newest part and for every earlier part, and must have written it down before
   * the answer goes.
   *
   * ⚠ ONE QUESTION OF A READER ABOUT A STEP AT A TIME, AND A FLOOR BETWEEN TWO: a page left open, or a script in a loop, must not
   * keep a host reading. A question for an earlier part counts beside those for the newest.
   */
  async read(question: ConversationQuestion, read: () => Promise<void>): Promise<StepConversation> {
    const place = conversationPlaces(question.step).find((one) => (question.attempt === null ? one.current : one.attempt === question.attempt));
    if (!place) throw refusal.none();
    if (!place.path.endsWith(".jsonl")) throw refusal.ending();
    const earlier = question.before !== null;
    const reading = this.begin(`${question.reader}\n${question.step.id}\n${place.attempt}${earlier ? "\nearlier" : ""}`);
    try {
      const answer = await this.fromHost(question, place.path);
      if (!answer.unchanged && (earlier || !reading.audited)) {
        await read();
        reading.audited = true;
      }
      return answer;
    } finally {
      reading.asking = false;
      reading.at = this.now();
    }
  }

  private begin(key: string): Reading {
    const now = this.now();
    for (const [other, one] of this.readings) if (!one.asking && now - one.at > READING_ENDS_MS) this.readings.delete(other);
    const held = this.readings.get(key);
    if (held && (held.asking || now - held.at < CONVERSATION_FLOOR_MS)) throw refusal.soon();
    const reading: Reading = held ?? { asking: true, at: now, audited: false };
    reading.asking = true;
    // Put back as the newest, so that what is dropped is what was asked for longest ago.
    this.readings.delete(key);
    this.readings.set(key, reading);
    for (const [other, one] of this.readings) {
      if (this.readings.size <= READINGS_MAX) break;
      if (!one.asking) this.readings.delete(other);
    }
    return reading;
  }

  private async fromHost({ step, host, since, before }: ConversationQuestion, path: string): Promise<StepConversation> {
    const listed = await this.files.list(host.scope, host.id, "");
    if (listed.error !== null) throw refusal.noAnswer();
    if (listed.home === "") throw refusal.noHome();
    const inside = insideHome(path, listed.home);
    if (inside === null) throw refusal.outside();
    // A session goes on after the step that started it; the file of a command or of an `agent.run` is over with the step.
    const growing = (step.nodeType !== "host.exec" && step.nodeType !== "agent.run") || step.status === "running" || step.status === "waiting" || step.status === "queued";
    for (let look = 1; ; look++) {
      const { size, modified } = await this.look(host, inside);
      const version = createHash("sha256").update(JSON.stringify([path, size, modified])).digest("base64url").slice(0, 22);
      if (since === version) return { version, unchanged: true };
      if (before !== null && before > size) throw refusal.changed();
      const end = before ?? size;
      const offset = Math.max(0, end - CONVERSATION_BYTES);
      // ⚠ THE READ IS HELD TO THE FILE THAT WAS LOOKED AT: the agent looks for links again and compares size and time before and after.
      const readAt = async (at: number): Promise<Buffer> => {
        const got = await this.files.transfer(host.scope, host.id, { transferId: randomUUID(), entryId: randomUUID(), action: "read", path: inside, offset: at, size, modified });
        return Buffer.from(got.data, "base64").subarray(0, CONVERSATION_BYTES);
      };
      try {
        const bytes = (await readAt(offset)).subarray(0, end - offset);
        if (before !== null && !(await partEndsThere(bytes, offset, readAt))) throw refusal.changed();
        return { version, ...readConversationPart(bytes, { at: offset, growing: before === null && growing, earlier: before !== null }) };
      } catch (error) {
        const changed = error instanceof AppException && error.code === "FILES_TRANSFER_SOURCE_CHANGED";
        if (!changed || look >= LOOKS) throw changed ? refusal.unread() : refusedByAgent(error);
      }
    }
  }

  /** The file as it is now: a plain one, with no link on the way to it. The agent says so for each part of the path, whatever is in the folders. */
  private async look(host: ConversationQuestion["host"], path: string): Promise<Pick<FsTransferEntry, "size" | "modified">> {
    const seen = await this.files.transfer(host.scope, host.id, { transferId: randomUUID(), entryId: randomUUID(), action: "stat", path }).catch((error: unknown) => {
      throw refusedByAgent(error);
    });
    const entry = seen.entries[0];
    if (!entry) throw refusal.unread();
    if (entry.kind === "missing") throw refusal.gone();
    if (entry.kind === "link") throw refusal.link();
    if (entry.kind !== "file") throw refusal.notFile();
    return entry;
  }
}

const readers = new WeakMap<object, StepConversations>();

/** The one reader over these files, for the route and the MCP tool alike: a reader's questions count together. */
export function stepConversationsOf(files: Pick<AgentFilesService, "list" | "transfer">): StepConversations {
  const reader = readers.get(files) ?? new StepConversations(files);
  readers.set(files, reader);
  return reader;
}

/** What a request for a conversation may hold beside the run and the step. ⚠ ANYTHING ELSE IS REFUSED: above all, the name of a file. */
export function conversationQuery(query: Readonly<Record<string, unknown>>): { attempt: number | null; since: string | undefined; before: number | null } {
  const other = Object.keys(query).find((key) => key !== "attempt" && key !== "since" && key !== "before");
  if (other !== undefined) throw new AppException("VALIDATION_ERROR", "A conversation is asked for by its run, its step, the number of an attempt and a place in it as a number; nothing else is taken, and no file", 400);
  const { attempt, since, before } = query;
  if (attempt !== undefined && (typeof attempt !== "string" || !/^[1-9]\d{0,5}$/.test(attempt))) throw new AppException("VALIDATION_ERROR", "attempt is the number of an attempt", 400);
  if (since !== undefined && typeof since !== "string") throw new AppException("VALIDATION_ERROR", "since is the version of an answer", 400);
  if (before !== undefined && (typeof before !== "string" || !/^[1-9]\d{0,14}$/.test(before))) throw new AppException("VALIDATION_ERROR", "before is the from of an earlier answer, a number above 0", 400);
  if (before !== undefined && since !== undefined) throw new AppException("VALIDATION_ERROR", "since is for the newest part, before for an earlier one: one of them is taken", 400);
  return { attempt: attempt === undefined ? null : Number(attempt), since, before: before === undefined ? null : Number(before) };
}
