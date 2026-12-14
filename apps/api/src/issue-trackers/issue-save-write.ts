/**
 * Writes the files `issue.get` saved to a host, through the server's own file transfer
 * (`FileTransfersService`): create, manifest with digests, start, chunks, commit. No replace:
 * a file that is already there fails the step (`SAVE_CONFLICT`) and nothing is overwritten.
 *
 * ⚠ NOTHING HERE LOGS A PATH OR A BYTE: the names and the contents are the tracker's.
 */
import { randomUUID } from "node:crypto";
import type { IssueSaveSkipped } from "@pdmux/core";
import { FILE_TRANSFER_CHUNK_BYTES } from "@pdmux/protocol";
import { AppException } from "../common/app-exception";
import type { FileTransfersService, TransferOwner } from "../file-transfers/file-transfers.service";
import { cutText } from "../common/text-cut";
import { sha256 } from "./issue-save";
import { TrackerFailure } from "./tracker";

export type SaveTransfers = Pick<FileTransfersService, "create" | "manifest" | "control" | "get" | "chunk" | "commit">;

/**
 * The handle a save's owner holds on a write in progress: `aborted` is set at the step's deadline (the writer starts nothing
 * more), and `cancel` is the transfer's cancel once it exists, so the owner can have the agent remove its staged file.
 */
export interface WriteControl {
  aborted: boolean;
  cancel?: () => Promise<void>;
}

export interface SaveFile {
  /** Relative to the folder. */
  path: string;
  data: Buffer;
}

/** One save's files on their way to the host. */
export interface FileWrite {
  owner: TransferOwner;
  folder: string;
  files: readonly SaveFile[];
  /** What the save left out and why: a writer that only records the write (a dry run's) says it too. */
  skipped: readonly IssueSaveSkipped[];
  deadlineAt: number | null;
  control: WriteControl;
  now: () => number;
}

/**
 * What writes a save's files to the host. The engine hands one out through its way out (`WorkflowEngine.outward`):
 * the server's file transfers in a run, a writer that records and refuses in a dry run.
 */
export type FileWriter = (write: FileWrite) => Promise<void>;

/** The writer that sends the files through the server's file transfers. */
export function transferWriter(transfers: SaveTransfers): FileWriter {
  return ({ owner, folder, files, deadlineAt, control, now }) => writeFiles(transfers, owner, folder, files, deadlineAt, control, now);
}

/** How long the transfer may take to start running before the step gives up on it. */
const START_WAIT_MS = 15_000;

/** The code and sentence of a save that ran out of time: it may have written some files, so it is not "nothing was changed". */
export const SAVE_TIMEOUT_MESSAGE = "The save did not finish in time and may be incomplete; some files may have been written";

function failure(error: unknown): TrackerFailure {
  if (error instanceof TrackerFailure) return error;
  if (error instanceof AppException) {
    if (error.code === "FILES_TRANSFER_CONFLICT" || error.code === "FILES_TRANSFER_TYPE_CONFLICT") {
      return new TrackerFailure("SAVE_CONFLICT", "A file the issue would be saved as is already in the folder; nothing was replaced", "never");
    }
    if (error.code === "HOST_FILES_TRANSFER_UNSUPPORTED") {
      return new TrackerFailure("AGENT_TOO_OLD", "This host's agent is too old to receive files. Update the agent from the Hosts screen.", "never");
    }
    if (error.code === "HOST_DISABLED") return new TrackerFailure("HOST_DISABLED", "This host is disabled", "never");
    // A retry can never get past these: a link in the path, or a path the agent does not write.
    if (error.code === "FILES_TRANSFER_LINK") return new TrackerFailure("SAVE_LINK", "A folder in the save path is a link; nothing is written through a link", "never");
    if (error.code === "FILES_TRANSFER_PATH") return new TrackerFailure("SAVE_FOLDER_INVALID", "The host refuses this path", "never");
    return new TrackerFailure("SAVE_FAILED", `The host could not take the files (${error.code})`, "policy");
  }
  return new TrackerFailure("SAVE_FAILED", "The host could not take the files", "policy");
}

export async function writeFiles(
  transfers: SaveTransfers,
  owner: TransferOwner,
  folder: string,
  files: readonly SaveFile[],
  deadlineAt: number | null = null,
  control: WriteControl = { aborted: false },
  now: () => number = Date.now,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  const id = randomUUID();
  let created = false;
  const written: string[] = [];
  // ⚠ NOTHING IS STARTED AFTER THE STEP'S DEADLINE: the step has already told the run it may be incomplete, and a write that
  // went on afterwards would make that sentence untrue in the other direction.
  const late = (): void => {
    if (control.aborted || (deadlineAt !== null && now() >= deadlineAt)) throw new TrackerFailure("SAVE_TIMEOUT", SAVE_TIMEOUT_MESSAGE, "never");
  };
  try {
    late();
    await transfers.create(owner, { id, direction: "upload", basePath: folder, selection: [] });
    created = true;
    control.cancel = async () => void (await transfers.control(owner, id, "cancel"));
    const stamp = new Date(now()).toISOString();
    const entries = files.map((file) => ({ file, id: randomUUID() }));
    await transfers.manifest(owner, id, entries.map(({ file, id: entryId }) => ({ id: entryId, path: file.path, kind: "file" as const, size: file.data.length, fingerprint: sha256(file.data), modified: stamp })));
    await transfers.control(owner, id, "start");
    const until = now() + START_WAIT_MS;
    for (;;) {
      late();
      const job = await transfers.get(owner, id);
      if (job.state === "running") break;
      if (job.state !== "queued" && job.state !== "draft") throw new TrackerFailure("SAVE_FAILED", "The host did not start taking the files", "policy");
      if (now() >= until) throw new TrackerFailure("SAVE_FAILED", "The host did not start taking the files in time", "policy");
      await sleep(50);
    }
    for (const { file, id: entryId } of entries) {
      let offset = 0;
      do {
        late();
        const chunk = file.data.subarray(offset, offset + FILE_TRANSFER_CHUNK_BYTES);
        await transfers.chunk(owner, id, entryId, offset, sha256(chunk), chunk);
        offset += chunk.length;
      } while (offset < file.data.length);
      late();
      await transfers.commit(owner, id, entryId);
      written.push(file.path);
    }
  } catch (error) {
    if (created) await transfers.control(owner, id, "cancel").catch(() => undefined);
    const failed = failure(error);
    if (written.length === 0) throw failed;
    // A partial save says which files were written (their names are the tracker's: this is the step's output, never an audit).
    const list = written.join(", ");
    throw new TrackerFailure(failed.code, `${failed.message}. Written before it stopped: ${list.length > 250 ? `${cutText(list, 250).text}...` : list}`, failed.retry, failed.status);
  }
}
