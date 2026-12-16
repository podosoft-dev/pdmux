/** The save half of `issue.get`: what to write, what to leave out and why. See `issue-save.ts` for the rules it applies. */
import { ISSUE_SAVE_LIMITS, type IssueSaved, type IssueSaveSkipped, type TrackedIssueDetail } from "@pdmux/core";
import type { TransferOwner } from "../file-transfers/file-transfers.service";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressSender } from "../http-connections/http-egress";
import { attachmentPolicy, fetchAttachment, issueMarkdown, savedName } from "./issue-save";
import { SAVE_TIMEOUT_MESSAGE, type FileWriter, type SaveFile, type WriteControl } from "./issue-save-write";
import { systemClock, TrackerFailure, type TrackerClock } from "./tracker";

export interface SaveSettings {
  folder: string;
  attachments: boolean;
  maxFileBytes: number;
  maxFiles: number;
}

export interface SaveContext {
  connection: ResolvedConnection;
  send: EgressSender;
  /** What writes the files to the host: the server's file transfers, or a dry run's writer that holds them back. */
  write: FileWriter;
  owner: TransferOwner;
  /** The host's name, which a dry run says. */
  host: string;
  timeoutMs: number;
  deadlineAt: number | null;
  clock?: TrackerClock;
  /** A dry run: nothing is downloaded. The attachments are listed with the sizes the tracker declares, and `null` where it declares none. */
  preview?: boolean;
}

const MIB = 1024 * 1024;

/** The settings a node's `save` block stands for, with the defaults filled in. The folder is the caller's: it is a template. */
export function saveSettings(block: Record<string, unknown>, folder: string): SaveSettings {
  const { maxFileMiB, maxFiles } = ISSUE_SAVE_LIMITS;
  return {
    folder,
    attachments: block.attachments === true,
    maxFileBytes: (typeof block.maxFileMiB === "number" ? block.maxFileMiB : maxFileMiB.default) * MIB,
    maxFiles: typeof block.maxFiles === "number" ? block.maxFiles : maxFiles.default,
  };
}

/**
 * Fetches what a save writes and writes it. `ready` is told what the save is about to write, the answer it returns
 * once written, before the write: a dry run, whose writer writes nothing, answers with it (`docs/WORKFLOWS.md` §5.6).
 */
export async function saveIssue(
  context: SaveContext,
  detail: TrackedIssueDetail,
  settings: SaveSettings,
  control: WriteControl = { aborted: false },
  ready?: (answer: { saved: IssueSaved; skipped: IssueSaveSkipped[] }) => void,
): Promise<{ saved: IssueSaved; skipped: IssueSaveSkipped[] }> {
  const total = ISSUE_SAVE_LIMITS.totalMiB * MIB;
  const markdown = issueMarkdown(detail);
  const files: SaveFile[] = [{ path: "issue.md", data: Buffer.from(markdown.text, "utf8") }];
  let bytes = files[0]?.data.length ?? 0;
  const saved: IssueSaved["files"] = [];
  const skipped: IssueSaveSkipped[] = [];
  if (settings.attachments && detail.attachments) {
    const policy = attachmentPolicy(context.connection, detail.key);
    for (const [index, attachment] of detail.attachments.entries()) {
      const name = savedName(index + 1, attachment.name);
      const skip = (reason: IssueSaveSkipped["reason"]): void => void skipped.push({ name, reason });
      if (index >= settings.maxFiles) {
        skip("over-count");
        continue;
      }
      // A size the tracker declares can only turn a download away, never let one in.
      if (attachment.size !== null && attachment.size > settings.maxFileBytes) {
        skip("too-large");
        continue;
      }
      // What is left of the step's total: a download is asked for no more than that, and a declared size above it is not asked for.
      const left = total - bytes;
      if (left <= 0 || (attachment.size !== null && attachment.size > left)) {
        skip("over-total");
        continue;
      }
      if (context.preview === true) {
        // A dry run learns nothing by downloading: the address is checked as a download would be, the declared size is the size.
        const reachable = (() => {
          try {
            return policy.allows(new URL(attachment.ref));
          } catch {
            return false;
          }
        })();
        if (!reachable) {
          skip("host-not-allowed");
          continue;
        }
        if (attachment.size !== null) bytes += attachment.size;
        files.push({ path: `attachments/${name}`, data: Buffer.alloc(0), size: attachment.size });
        saved.push({ name, path: `${settings.folder}/attachments/${name}`, size: attachment.size, mediaType: attachment.mediaType });
        continue;
      }
      const maxBytes = Math.min(settings.maxFileBytes, left);
      const got = await fetchAttachment(context.connection, policy, context.send, attachment.ref, {
        maxBytes,
        timeoutMs: context.timeoutMs,
        deadlineAt: context.deadlineAt,
        clock: context.clock ?? systemClock,
        // Only what the tracker's API listed (Jira) may carry the connection's credentials; a link found in text never does.
        listed: attachment.source === "issue",
      });
      if (!got.ok) {
        // Too long for what was left (and not for the per-file limit) is the total's doing.
        skip(got.reason === "too-large" && maxBytes < settings.maxFileBytes ? "over-total" : got.reason);
        continue;
      }
      bytes += got.body.length;
      files.push({ path: `attachments/${name}`, data: got.body });
      saved.push({ name, path: `${settings.folder}/attachments/${name}`, size: got.body.length, mediaType: got.mediaType ?? attachment.mediaType });
    }
  }
  const clock = context.clock ?? systemClock;
  const answer = { saved: { folder: settings.folder, issuePath: `${settings.folder}/issue.md`, issueCut: markdown.cut, files: saved, bytes }, skipped };
  ready?.(answer);
  await context.write({ owner: context.owner, host: context.host, folder: settings.folder, files, skipped, deadlineAt: context.deadlineAt, control, now: () => clock.now() });
  return answer;
}

/** The most saves holding files at once in one API process, whatever the organisations: 4 of about 51 MiB each. */
export const SAVE_PROCESS_MAX = 4;

/** How long a slot waits for the agent to answer a cancel at the step's deadline before it is freed anyway. */
export const SAVE_CANCEL_BOUND_MS = 5_000;

/**
 * At most `max` saves at once per key (an organisation) in one API process: each holds up to about 51 MiB (the files and
 * the issue text) until its write ends, and one organisation's slow host must not hold another's places. A save that
 * cannot get a place waits inside its own deadline and then fails as `SAVE_TIMEOUT`, having written nothing.
 *
 * ⚠ A SLOW AGENT CALL CANNOT KEEP A PLACE PAST THE STEP'S DEADLINE: there the write is told to stop (`control.aborted`),
 * its transfer is cancelled so the agent removes the file it staged, and the place is freed when that cancel returns or
 * after `cancelBoundMs`, whichever comes first. The hung call itself is not killed; it starts nothing when it returns.
 */
export class SaveSlots {
  private readonly keys = new Map<string, { free: number; waiting: Array<() => void> }>();
  /** The places in the whole process, across organisations. */
  private readonly everyone: { free: number; waiting: Array<() => void> };

  constructor(private readonly max: number, private readonly cancelBoundMs: number = SAVE_CANCEL_BOUND_MS, processMax: number = SAVE_PROCESS_MAX) {
    this.everyone = { free: processMax, waiting: [] };
  }

  async run<T>(key: string, deadlineAt: number | null, now: () => number, work: (control: WriteControl) => Promise<T>): Promise<T> {
    const slots = this.of(key);
    await this.take(slots, deadlineAt, now);
    try {
      await this.take(this.everyone, deadlineAt, now);
    } catch (error) {
      this.release(key, slots);
      throw error;
    }
    const control: WriteControl = { aborted: false };
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.release(key, slots);
      this.releaseEveryone();
    };
    const timer = deadlineAt === null ? null : setTimeout(() => {
      control.aborted = true;
      const cancelled = Promise.resolve(control.cancel?.()).catch(() => undefined);
      const bound = new Promise<void>((resolve) => setTimeout(resolve, this.cancelBoundMs));
      void Promise.race([cancelled, bound]).then(release);
    }, Math.max(0, deadlineAt - now()));
    try {
      return await work(control);
    } finally {
      if (timer) clearTimeout(timer);
      release();
    }
  }

  private of(key: string): { free: number; waiting: Array<() => void> } {
    let slots = this.keys.get(key);
    if (!slots) {
      slots = { free: this.max, waiting: [] };
      this.keys.set(key, slots);
    }
    return slots;
  }

  private take(slots: { free: number; waiting: Array<() => void> }, deadlineAt: number | null, now: () => number): Promise<void> {
    if (slots.free > 0) {
      slots.free -= 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      const timer = deadlineAt === null ? null : setTimeout(() => {
        const index = slots.waiting.indexOf(wake);
        if (index >= 0) slots.waiting.splice(index, 1);
        reject(new TrackerFailure("SAVE_TIMEOUT", SAVE_TIMEOUT_MESSAGE, "never"));
      }, Math.max(0, deadlineAt - now()));
      slots.waiting.push(wake);
    });
  }

  private releaseEveryone(): void {
    const next = this.everyone.waiting.shift();
    if (next) next();
    else this.everyone.free += 1;
  }

  private release(key: string, slots: { free: number; waiting: Array<() => void> }): void {
    const next = slots.waiting.shift();
    if (next) next();
    else {
      slots.free += 1;
      // A key with every place free holds nothing: forget it.
      if (slots.free === this.max && this.keys.get(key) === slots) this.keys.delete(key);
    }
  }
}
