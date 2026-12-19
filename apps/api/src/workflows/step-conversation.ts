import { createHash, randomUUID } from "node:crypto";

import { conversationPlaces, readConversation, type Conversation } from "@pdmux/core";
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

/** How much of the file is read, from its end. */
export const CONVERSATION_BYTES = FS_CHUNK_BYTES;
/** One reader's questions about one step are at least this far apart: each may make the host read and send a whole mebibyte. */
export const CONVERSATION_FLOOR_MS = 2_000;
/** A file that is being written may change between the look at it and the read: it is looked at again this often. */
const LOOKS = 4;
/** A reader who asked nothing for this long has closed the conversation: opening it again is a new reading, and a new audit record. */
const READING_ENDS_MS = 10 * 60_000;
/** The most readings remembered; what is dropped at worst leaves one audit record more. */
const READINGS_MAX = 2_000;

export interface StepConversation extends Partial<Conversation> {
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
   * The conversation, for somebody who may read that host's files: the caller asked that first. `read` is told once for each reading
   * that a conversation is about to be handed out, and must have written it down before the answer goes.
   *
   * ⚠ ONE QUESTION OF A READER ABOUT A STEP AT A TIME, AND A FLOOR BETWEEN TWO: a page left open, or a script in a loop, must not
   * keep a host reading.
   */
  async read(question: ConversationQuestion, read: () => Promise<void>): Promise<StepConversation> {
    const place = conversationPlaces(question.step).find((one) => (question.attempt === null ? one.current : one.attempt === question.attempt));
    if (!place) throw refusal.none();
    if (!place.path.endsWith(".jsonl")) throw refusal.ending();
    const reading = this.begin(`${question.reader}\n${question.step.id}\n${place.attempt}`);
    try {
      const answer = await this.fromHost(question, place.path);
      if (!answer.unchanged && !reading.audited) {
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

  private async fromHost({ step, host, since }: ConversationQuestion, path: string): Promise<StepConversation> {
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
      const offset = Math.max(0, size - CONVERSATION_BYTES);
      try {
        // ⚠ THE READ IS HELD TO THE FILE THAT WAS LOOKED AT: the agent looks for links again and compares size and time before and after.
        const got = await this.files.transfer(host.scope, host.id, { transferId: randomUUID(), entryId: randomUUID(), action: "read", path: inside, offset, size, modified });
        const bytes = Buffer.from(got.data, "base64").subarray(-CONVERSATION_BYTES);
        return { version, ...readConversation(bytes.toString("utf8"), { startCut: offset > 0, growing }) };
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

/** What a request for a conversation may hold beside the run and the step. ⚠ ANYTHING ELSE IS REFUSED: above all, the name of a file. */
export function conversationQuery(query: Readonly<Record<string, unknown>>): { attempt: number | null; since: string | undefined } {
  const other = Object.keys(query).find((key) => key !== "attempt" && key !== "since");
  if (other !== undefined) throw new AppException("VALIDATION_ERROR", "A conversation is asked for by its run, its step and the number of an attempt; nothing else is taken, and no file", 400);
  const { attempt, since } = query;
  if (attempt !== undefined && (typeof attempt !== "string" || !/^[1-9]\d{0,5}$/.test(attempt))) throw new AppException("VALIDATION_ERROR", "attempt is the number of an attempt", 400);
  if (since !== undefined && typeof since !== "string") throw new AppException("VALIDATION_ERROR", "since is the version of an answer", 400);
  return { attempt: attempt === undefined ? null : Number(attempt), since };
}
