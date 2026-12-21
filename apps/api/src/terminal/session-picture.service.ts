import { createHash, randomUUID } from "node:crypto";
import { PICTURE_REFUSALS } from "@pdmux/core";
import { FILE_TRANSFER_CAPABILITY, FILE_TRANSFER_CHUNK_BYTES, type FsDir } from "@pdmux/protocol";
import type { AgentFilesService } from "../agents/agent-files.service";
import type { AgentRegistryService } from "../agents/agent-registry.service";
import { AppException } from "../common/app-exception";
import { KeyedMutex } from "../desktop/keyed-mutex";
import type { HostsService } from "../hosts/hosts.service";
import { transferFingerprint } from "../issue-trackers/issue-save-write";
import { ProductLogger } from "../logging/product-logger";
import {
  hasRoom,
  hostPicturePath,
  inspectPicture,
  isExpired,
  isSpare,
  PICTURE_FOLDER,
  PICTURE_SPARE_MS,
  pictureName,
  picturesIn,
  PictureStopped,
  PICTURES_AT_ONCE,
  readPictureBody,
  until,
  type Picture,
  type StoredPicture,
} from "./session-picture";

/** The body is in memory from its first byte, so a slow one may not keep one of the few places for long. */
const BODY_MS = 60_000;
/** The host's part: ten slices over a slow line. The web proxy waits a little longer (`APP_PROXY_TIMEOUTS`). */
const STORE_MS = 50_000;
/** The longest a request stays silent, in seconds, for Bun's idle timeout. */
export const PICTURE_REQUEST_SECONDS = (BODY_MS + STORE_MS) / 1000 + 10;

const CLEAN_EVERY_MS = 24 * 60 * 60_000;
const SWEEP_MS = 60 * 60_000;
const REMOVALS_FAILED = 3;
/** Interrupted uploads remembered until their host's agent is back; the oldest is forgotten first. */
const LEFT_MAX = 1_000;

export interface PictureDependencies {
  files: Pick<AgentFilesService, "transfer" | "list" | "remove">;
  hosts: Pick<HostsService, "get" | "getById">;
  registry: Pick<AgentRegistryService, "isReady" | "onHostConnect" | "connectedHostIds">;
  now?: () => number;
}

export interface TakenPicture extends Picture {
  /** Absolute, on the host. */
  path: string;
}

/** One file on its way to a host. */
interface Upload {
  scope: string;
  hostId: string;
  transferId: string;
  entryId: string;
  path: string;
  size: number;
  startedAt: number;
  /** The agent was asked to give it its final name, so the file may be there. */
  published: boolean;
  /** A frame about it went out and was not answered yet. */
  asked: boolean;
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const codeOf = (error: unknown): string | null => (error instanceof AppException ? error.code : null);

/** The agent answered that another file has the name: that file is not ours to remove. */
const TAKEN_NAME: ReadonlySet<string | null> = new Set(["FILES_TRANSFER_CONFLICT", "FILES_TRANSFER_TYPE_CONFLICT"]);
const TOLD: ReadonlySet<string> = new Set(PICTURE_REFUSALS);

/**
 * What the person is told. ⚠ THE AGENT'S CODE IS TEXT FROM THE HOST: the known ones are translated, and nothing of
 * any other is passed on.
 */
function refusal(error: unknown): AppException {
  if (error instanceof PictureStopped) return new AppException("PICTURE_TIMEOUT", "The picture did not reach the host in time", 504);
  const code = codeOf(error);
  if (error instanceof AppException && TOLD.has(error.code)) return error;
  switch (code) {
    case "HOST_FILES_UNSUPPORTED":
    case "HOST_FILES_TRANSFER_UNSUPPORTED": return agentTooOld();
    case "FILES_TRANSFER_LINK": return new AppException("PICTURE_FOLDER_LINK", "The folder for pictures is a symbolic link on this host", 409);
    case "FILES_TRANSFER_TIMEOUT": return new AppException("PICTURE_TIMEOUT", "The picture did not reach the host in time", 504);
    default: return new AppException("PICTURE_WRITE_FAILED", "The host could not store the picture", 502);
  }
}

function agentTooOld(): AppException {
  return new AppException("PICTURE_AGENT_TOO_OLD", "Update this host's agent to put pictures into its sessions", 409);
}

/**
 * Stores a picture on the host of a terminal session, and removes the old ones (docs/FILE-TRANSFERS.md, "Pictures put
 * into a session"). Who may do it is the route's decision; this acts in the scope it was given.
 *
 * ⚠ WRITTEN THROUGH THE AGENT'S TRANSFER FRAMES, NOT AS A FILE TRANSFER JOB. The agent writes beside the final name and
 * links it only when every byte is there, so a file that has the name is whole. A job would wait behind a folder that
 * somebody is sending, and show in their transfers.
 *
 * SEVERAL API PROCESSES: an agent is connected to one of them, and only that one can reach it. So what is counted and
 * ordered per host is ordered here. While an agent moves from one process to another two may clean at once: a removal
 * names one file that is past its time, and the second finds it gone.
 */
export class SessionPictureService {
  private readonly logger = new ProductLogger(SessionPictureService.name);
  private readonly now: () => number;
  /** One picture at a time for a host: the room in its folder is counted, then used. */
  private readonly turns = new KeyedMutex();
  private taking = 0;
  private readonly cleanedAt = new Map<string, number>();
  /** Uploads that failed and are still to be taken back from their host. */
  private readonly left = new Set<Upload>();

  constructor(private readonly deps: PictureDependencies) {
    this.now = deps.now ?? Date.now;
  }

  /** Cleans a host's folder when its agent connects and once a day after that. Returns what stops it. */
  start(): () => void {
    const off = this.deps.registry.onHostConnect((hostId) => {
      // What the connection before this one was asked is never answered any more.
      void this.takeBack((upload) => upload.hostId === hostId);
      void this.cleanDaily(hostId);
    });
    const timer = setInterval(() => this.sweep(), SWEEP_MS);
    timer.unref?.();
    return () => { off(); clearInterval(timer); };
  }

  /** Reads the picture of a request, checks it and stores it on the host. */
  async take(scope: string, hostId: string, request: Request): Promise<TakenPicture> {
    await this.assertTakes(scope, hostId);
    if (this.taking >= PICTURES_AT_ONCE) throw new AppException("PICTURE_BUSY", "Too many pictures are on their way; try again in a moment", 429);
    this.taking += 1;
    try {
      const bytes = await readPictureBody(request, AbortSignal.any([request.signal, AbortSignal.timeout(BODY_MS)]));
      const picture = inspectPicture(bytes);
      const path = await this.store(scope, hostId, picture, AbortSignal.any([request.signal, AbortSignal.timeout(STORE_MS)]));
      return { ...picture, path };
    } catch (error) {
      const told = refusal(error);
      if (!request.signal.aborted) this.logger.warn(`Picture refused host=${hostId} code=${told.code}`);
      throw told;
    } finally {
      this.taking -= 1;
    }
  }

  /** Asked before the body is read: ten MiB are not taken for a host that cannot have them. */
  private async assertTakes(scope: string, hostId: string): Promise<void> {
    const host = await this.deps.hosts.get(scope, hostId);
    if (!host.enabled) throw new AppException("HOST_DISABLED", "This host is disabled", 409);
    if (!this.deps.registry.isReady(hostId)) throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
    if (!host.capabilities?.includes(FILE_TRANSFER_CAPABILITY)) throw agentTooOld();
  }

  private async store(scope: string, hostId: string, picture: Picture, signal: AbortSignal): Promise<string> {
    const turn = this.turns.acquire([hostId]);
    try {
      await until(turn, signal);
      return await this.write(scope, hostId, picture, signal);
    } finally {
      void turn.then((release) => release());
    }
  }

  private async write(scope: string, hostId: string, { bytes, type }: Picture, signal: AbortSignal): Promise<string> {
    const { files } = this.deps;
    const startedAt = this.now();
    const name = pictureName(type, startedAt);
    const upload: Upload = {
      scope, hostId, transferId: randomUUID(), entryId: randomUUID(), path: `${PICTURE_FOLDER}/${name}`, size: bytes.byteLength, startedAt, published: false, asked: false,
    };
    // Refused for a link anywhere in the path, so nothing below reads or removes through one.
    await until(files.transfer(scope, hostId, { transferId: upload.transferId, entryId: randomUUID(), action: "mkdir", path: PICTURE_FOLDER }), signal);
    const listing = await until(files.list(scope, hostId, PICTURE_FOLDER), signal);
    if (listing.home === "") throw new AppException("PICTURE_WRITE_FAILED", "The host did not read the folder for pictures", 502);
    const path = listing.path === PICTURE_FOLDER ? hostPicturePath(listing.home, name) : null;
    if (path === null) throw new AppException("PICTURE_PATH_INVALID", "The host did not name a folder a path can be pasted from", 502);
    const expired = await this.makeRoom(scope, hostId, listing, bytes.byteLength, signal);

    let answered: Promise<unknown> = Promise.resolve();
    const ask = async (input: { action: "write" | "commit"; offset?: number; data?: string; digest: string }) => {
      const { transferId, entryId, size } = upload;
      const answer = files.transfer(scope, hostId, { transferId, entryId, path: upload.path, size, ...input });
      upload.asked = true;
      answered = answer.then(() => { upload.asked = false; }, () => { upload.asked = false; });
      return until(answer, signal);
    };
    try {
      for (let offset = 0; offset < bytes.byteLength; offset += FILE_TRANSFER_CHUNK_BYTES) {
        const slice = bytes.subarray(offset, offset + FILE_TRANSFER_CHUNK_BYTES);
        await ask({ action: "write", offset, data: Buffer.from(slice).toString("base64"), digest: sha256(slice) });
      }
      upload.published = true;
      const stored = await ask({ action: "commit", digest: transferFingerprint(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) });
      if (!stored.committed) throw new AppException("PICTURE_WRITE_FAILED", "The host did not store the picture", 502);
    } catch (error) {
      if (TAKEN_NAME.has(codeOf(error))) upload.published = false;
      // ⚠ AFTER THE FRAME THAT IS STILL OUT. The agent works on frames side by side: a discard that came before the
      // first slice would find nothing to discard, and the slice would then stay.
      this.left.add(upload);
      void answered.then(() => this.takeBack((one) => one === upload));
      throw error;
    }
    void this.removeAll(scope, hostId, expired);
    return path;
  }

  /**
   * Makes room for `bytes` more when the folder is full: the expired first, then those over a day old, oldest first.
   * Throws `PICTURE_FOLDER_FULL` when that is not enough. Returns the expired that are still there, for after the upload.
   */
  private async makeRoom(scope: string, hostId: string, listing: FsDir, bytes: number, signal: AbortSignal): Promise<StoredPicture[]> {
    const now = this.now();
    let kept = picturesIn(listing);
    if (!hasRoom(kept, bytes)) {
      const expired = kept.filter((picture) => isExpired(picture, now));
      const spare = kept.filter((picture) => !isExpired(picture, now) && isSpare(picture, now));
      for (const group of [expired, ...spare.map((picture) => [picture])]) {
        if (hasRoom(kept, bytes)) break;
        const gone = await until(this.removeAll(scope, hostId, group), signal);
        kept = kept.filter((picture) => !gone.has(picture.name));
      }
      if (!hasRoom(kept, bytes)) throw new AppException("PICTURE_FOLDER_FULL", "The folder for pictures on this host is full", 409);
    }
    return kept.filter((picture) => isExpired(picture, now));
  }

  /** Removes these one by one and returns the names that are gone. Never throws: a failed cleaning fails no upload. */
  private async removeAll(scope: string, hostId: string, pictures: readonly StoredPicture[]): Promise<Set<string>> {
    const gone = new Set<string>();
    let failed = 0;
    for (const { name } of pictures) {
      // A file that cannot be removed does not keep the others; a host that answers nothing is not asked 200 times.
      if (failed === REMOVALS_FAILED) break;
      const removed = await this.deps.files.remove(scope, hostId, `${PICTURE_FOLDER}/${name}`, false).catch(() => null);
      if (removed?.error === null) gone.add(name);
      else failed += 1;
    }
    return gone;
  }

  /** Takes back what failed uploads left: the staged part, and the file itself when it may have got its name. Never throws. */
  private async takeBack(which: (upload: Upload) => boolean): Promise<void> {
    const { files } = this.deps;
    for (const upload of [...this.left].filter(which)) {
      if (!this.left.delete(upload)) continue;
      const { scope, hostId, transferId, entryId, path, size } = upload;
      const discarded = await files.transfer(scope, hostId, { transferId, entryId, action: "discard", path, size }).catch(() => null);
      // An answer with an error says that the file was not there.
      const removed = !upload.published || (await files.remove(scope, hostId, path, false).catch(() => null));
      if (discarded && removed) continue;
      // The host is away: it is asked again when its agent is back.
      upload.asked = false;
      this.left.add(upload);
      this.logger.warn(`Interrupted picture not taken back yet host=${hostId}`);
    }
    for (const upload of [...this.left].slice(0, -LEFT_MAX)) this.left.delete(upload);
  }

  private sweep(): void {
    for (const hostId of this.deps.registry.connectedHostIds()) void this.cleanDaily(hostId);
    // After a day the agent has removed the part itself, and the file goes with the expired ones.
    for (const upload of [...this.left]) if (this.now() - upload.startedAt > PICTURE_SPARE_MS) this.left.delete(upload);
    void this.takeBack((upload) => !upload.asked);
  }

  /** Removes a host's old pictures, once a day. Never throws. */
  private async cleanDaily(hostId: string): Promise<void> {
    const now = this.now();
    const last = this.cleanedAt.get(hostId);
    if (last !== undefined && now - last < CLEAN_EVERY_MS) return;
    this.cleanedAt.set(hostId, now);
    try {
      const host = await this.deps.hosts.getById(hostId);
      if (host) await this.clean(host.organizationId, hostId);
    } catch {
      // The host is disabled, away or busy, or its agent has not said yet what it can do: the next sweep asks again.
      this.cleanedAt.delete(hostId);
    }
  }

  private async clean(scope: string, hostId: string): Promise<void> {
    // ⚠ ASKED FIRST, BECAUSE A LISTING FOLLOWS A LINK. Refused for a link on the way, and a link in its place says so.
    const folder = await this.deps.files.transfer(scope, hostId, { transferId: randomUUID(), entryId: randomUUID(), action: "stat", path: PICTURE_FOLDER });
    if (folder.entries[0]?.kind !== "directory") return;
    const now = this.now();
    const expired = picturesIn(await this.deps.files.list(scope, hostId, PICTURE_FOLDER)).filter((picture) => isExpired(picture, now));
    const gone = await this.removeAll(scope, hostId, expired);
    if (gone.size > 0) this.logger.log(`Old pictures removed host=${hostId} count=${gone.size}`);
  }
}
