import { randomUUID } from "node:crypto";

import type { ExecOutput } from "@pdmux/protocol";

import { ProductLogger } from "../logging/product-logger";

/**
 * What the commands that run now have printed, for the run page to show before they end.
 *
 * ⚠ IN MEMORY AND NOWHERE ELSE. A command prints what it likes, a secret too; its result is the record and is stored as it
 * always was. This copy is never written to the database, a log or an audit record, never put in a live event (those reach every
 * page of an organization), and it is forgotten when the step ends, however it ends.
 *
 * ⚠ ONLY FROM THE HOST THE COMMAND WENT TO, AND ONLY WHILE A STEP WAITS FOR IT. An agent could otherwise write into another
 * host's step by naming its command.
 */

/** The most that is kept of one stream, in UTF-8 bytes: its newest. */
export const LIVE_OUTPUT_KEPT = 65_536;
/** The most commands kept at once. Past it the one that was heard from longest ago goes. */
export const LIVE_COMMANDS_KEPT = 256;
/** The most pieces one stream is kept in: one more for each place where text is missing. */
const LIVE_PARTS_KEPT = 64;
/** How many commands that ended, or that nobody waits for, are remembered so as not to be looked up again. */
const LIVE_REFUSED_KEPT = 2_048;
/** The most unknown commands of one host that are looked up at once. */
const LIVE_LOOKUPS_PER_HOST = 8;

/**
 * A piece of a stream. `missing` says that text before it did not arrive or is no longer kept. `unheard`, on the first piece only, says
 * that this process never had the start: it heard of the command while it ran, after a restart. It goes when the start is dropped for
 * its length, which is then why it is not there.
 */
export interface LivePart {
  text: string;
  missing: boolean;
  unheard?: true;
}

export interface LiveText {
  /** Changes with every change of the text, and is never the same for two commands. */
  version: string;
  stdout: LivePart[];
  stderr: LivePart[];
}

/** The step a host's command belongs to while that step waits for it; null when none does. */
export type LiveLookup = (hostId: string, commandId: string) => Promise<string | null>;

interface LiveCommand {
  hostId: string;
  stepId: string;
  /** This process did not send it and has had no frame of it yet. */
  late: boolean;
  /** False for a command whose agent could not be asked for its output. */
  asked: boolean;
  /** The `seq` the next frame should have. */
  next: number;
  id: string;
  changes: number;
  stdout: LivePart[];
  stderr: LivePart[];
}

const bytesOf = (parts: readonly LivePart[]): number => parts.reduce((sum, part) => sum + Buffer.byteLength(part.text, "utf8"), 0);

/** The end of a text, at most `max` UTF-8 bytes of it and no part of a character. */
function newest(text: string, max: number): string {
  const bytes = Buffer.from(text, "utf8");
  let start = Math.max(0, bytes.length - max);
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
}

/** The stream with new text at its end, held to the newest `LIVE_OUTPUT_KEPT` bytes. */
function grown(parts: readonly LivePart[], text: string, missing: boolean, unheard: boolean): LivePart[] {
  const last = parts.at(-1);
  // Two gaps with nothing between them are one.
  const joins = last !== undefined && (!missing || (last.missing && last.text === ""));
  const all = joins ? [...parts.slice(0, -1), { ...last, text: last.text + text }] : [...parts, ...(text || missing ? [{ text, missing, ...(unheard ? { unheard } : {}) }] : [])];
  const kept = all.slice(-LIVE_PARTS_KEPT);
  let cut = kept.length < all.length;
  let over = bytesOf(kept) - LIVE_OUTPUT_KEPT;
  while (over > 0) {
    const first = kept.shift();
    if (!first) break;
    const size = Buffer.byteLength(first.text, "utf8");
    if (size > over) kept.unshift({ text: newest(first.text, size - over), missing: true });
    cut = true;
    over -= size;
  }
  return cut ? kept.map((part, index) => (index === 0 ? { ...part, missing: true } : part)) : kept;
}

export class LiveOutputs {
  private readonly logger = new ProductLogger(LiveOutputs.name);
  private readonly commands = new Map<string, LiveCommand>();
  private readonly refused = new Set<string>();
  private readonly looking = new Map<string, { hostId: string; stepId: Promise<string | null> }>();
  private lookup: LiveLookup | null = null;

  /** Set once at start-up by whoever records which step waits for a command: after a restart this process does not know. */
  onUnknown(lookup: LiveLookup): void {
    this.lookup = lookup;
  }

  /** A step sends this command and waits for it. `asked` is false where its agent does not know the request. */
  begin(commandId: string, hostId: string, stepId: string, asked: boolean, late = false): void {
    this.commands.delete(commandId);
    this.commands.set(commandId, { hostId, stepId, asked, late, next: 0, id: randomUUID(), changes: 0, stdout: [], stderr: [] });
    for (const oldest of this.commands.keys()) {
      if (this.commands.size <= LIVE_COMMANDS_KEPT) break;
      this.commands.delete(oldest);
    }
  }

  /** One `execOutput` frame of a host; false when it is not taken. */
  async take(hostId: string, output: ExecOutput): Promise<boolean> {
    if (!this.commands.has(output.commandId) && !(await this.found(hostId, output.commandId))) return false;
    const held = this.commands.get(output.commandId);
    if (!held || held.hostId !== hostId || !held.asked) return false;
    if (output.seq === 0) {
      held.stdout = [];
      held.stderr = [];
    } else if (output.seq < held.next) return false;
    const gap = output.seq > held.next;
    const unheard = held.late && gap;
    held.late = false;
    held.stdout = grown(held.stdout, output.stdout, gap || output.stdoutCut, unheard);
    held.stderr = grown(held.stderr, output.stderr, gap || output.stderrCut, unheard);
    held.next = output.seq + 1;
    held.changes++;
    // The one heard from longest ago is the first to go (`begin`).
    this.commands.delete(output.commandId);
    this.commands.set(output.commandId, held);
    return true;
  }

  /**
   * What a step's command has printed so far. `asked` is null when this process did not send it and has heard nothing of it:
   * the server started again while it ran.
   */
  read(commandId: string): { asked: boolean | null; text: LiveText | null } {
    const held = this.commands.get(commandId);
    if (!held) return { asked: null, text: null };
    return { asked: held.asked, text: { version: `${held.id}:${held.changes}`, stdout: held.stdout, stderr: held.stderr } };
  }

  /**
   * The command ended: its result came, its time is over or it was never sent. ⚠ SAID BY THE HOST IT WENT TO: another host that
   * names it ends nothing.
   */
  forget(hostId: string, commandId: string): void {
    const held = this.commands.get(commandId);
    if (held && held.hostId !== hostId) return;
    this.commands.delete(commandId);
    this.refuse(`${hostId}:${commandId}`);
  }

  /** The step ended or lets go of its command, which may run on. */
  forgetStep(stepId: string): void {
    for (const [commandId, held] of this.commands) if (held.stepId === stepId) this.forget(held.hostId, commandId);
  }

  forgetHost(hostId: string): void {
    for (const [commandId, held] of this.commands) if (held.hostId === hostId) this.forget(hostId, commandId);
  }

  /** How many commands are held, for the specs. */
  get size(): number {
    return this.commands.size;
  }

  /** A command this process did not send: whether a recorded step waits for it, asked once and not for every frame. */
  private async found(hostId: string, commandId: string): Promise<boolean> {
    const key = `${hostId}:${commandId}`;
    if (!this.lookup || this.refused.has(key)) return false;
    let looking = this.looking.get(key);
    if (!looking) {
      if ([...this.looking.values()].filter((one) => one.hostId === hostId).length >= LIVE_LOOKUPS_PER_HOST) return false;
      looking = { hostId, stepId: this.lookup(hostId, commandId) };
      this.looking.set(key, looking);
    }
    try {
      const stepId = await looking.stepId;
      // It may have ended while it was looked up.
      if (this.refused.has(key)) return false;
      if (stepId === null) this.refuse(key);
      else if (!this.commands.has(commandId)) this.begin(commandId, hostId, stepId, true, true);
      return stepId !== null;
    } catch (error) {
      // Asked again with the next frame: the database was away, which says nothing of the command.
      this.logger.warn(`Look up a command's step failed: ${error instanceof Error ? error.name : "unknown"}`);
      return false;
    } finally {
      this.looking.delete(key);
    }
  }

  private refuse(key: string): void {
    this.refused.delete(key);
    this.refused.add(key);
    for (const oldest of this.refused) {
      if (this.refused.size <= LIVE_REFUSED_KEPT) break;
      this.refused.delete(oldest);
    }
  }
}
