import { ProductLogger } from "../logging/product-logger";
import { randomUUID } from "node:crypto";

import {
  FS_CHUNK_BYTES,
  FS_RESOLVE_MIN_AGENT,
  compareVersionStrings,
  type AgentDownstream,
  type FsChunk,
  type FsDir,
  type FsFile,
  type FsRemoved,
  type FsResolved,
  type FsWrote,
  type FsTransferRequest,
  type FsTransferResult,
  fsTransferRequestSchema,
  fsTransferResultSchema,
  FILE_TRANSFER_CAPABILITY,
} from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { HostsService } from "../hosts/hosts.service";
import { AgentRegistryService } from "./agent-registry.service";

/**
 * One directory listing or one file, out to an agent and back.
 *
 * WHY THIS IS PAIRED AND NOT STORED, which is the whole difference from the git
 * tree beside it: a tree is immutable per sha, so the server asks once, keeps the
 * answer forever and every later reader is a cache hit. A directory is true for
 * an INSTANT. Somebody creating a file and refreshing must see it, so there is
 * nothing to store and nothing to coalesce — the request waits for its own
 * answer, the way `exec` does, and this service is that pairing.
 *
 * ⚠ AND THE ANSWER IS MATCHED BY ID, NEVER BY PATH. Two reads of one path a
 * second apart are different answers; settling a new request with an old frame
 * because the path matched would show somebody a directory as it was before they
 * changed it, which is the one failure this feature cannot have.
 */

/** Long enough for a cold disk, short enough that a wedged host is not a hang. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * ⚠ A SLICE GETS LONGER THAN A LISTING DOES, and the reason is arithmetic. A
 * megabyte over a home connection is seconds, not milliseconds, so the listing's
 * budget would abort a transfer that was working perfectly. It still bounds the
 * wait: a download that stalls stops, it does not hang.
 */
const CHUNK_TIMEOUT_MS = 30_000;

/**
 * ⚠ A CEILING, BECAUSE A TREE VIEW IS A CLICK MULTIPLIER. Opening a directory
 * with fifty subdirectories is fifty potential requests, and a browser that
 * retries is more. This bounds what one host can be made to do at once; the
 * refusal is an answer, which is the rule `exec` states for the same reason.
 */
const MAX_IN_FLIGHT_PER_HOST = 16;

/** Everything an agent can answer a file request with. */
export type FsAnswer = FsDir | FsFile | FsChunk | FsWrote | FsRemoved | FsResolved | FsTransferResult;

/**
 * ⚠ SHORT, BECAUSE A POINTER IS WAITING. The agent answers within its own budget
 * (`FS_RESOLVE_CAPS.budgetMs`); this adds the round trip and a margin. Past it the
 * answer is "nothing is a link", which is exactly what the screen showed before.
 */
const RESOLVE_TIMEOUT_MS = 2_000;

/**
 * One printed path and what it names: the home-relative file, or an absolute file under the
 * temporary folder (`temp`, with `file` null), or neither.
 */
export interface ResolvedPath {
  path: string;
  file: string | null;
  temp: string | null;
}

interface Pending<T> {
  resolve: (value: T) => void;
  timer: NodeJS.Timeout;
  hostId: string;
}

export class AgentFilesService {
  private readonly logger = new ProductLogger(AgentFilesService.name);
  private readonly pending = new Map<string, Pending<FsAnswer>>();

  constructor(
    private readonly registry: AgentRegistryService,
    private readonly hosts: HostsService,
  ) {}

  /**
   * Called from the ingest path when an answer arrives.
   *
   * An id we are not waiting for is dropped without ceremony: that is what a
   * retry after a timeout looks like, and it is not an error.
   */
  settle(answer: FsAnswer, hostId?: string): void {
    const waiter = this.pending.get(answer.requestId);
    if (!waiter) return;
    if (hostId !== undefined && waiter.hostId !== hostId) return;
    this.pending.delete(answer.requestId);
    clearTimeout(waiter.timer);
    waiter.resolve(answer);
  }

  async transfer(organizationId: string, hostId: string, input: Omit<Partial<FsTransferRequest>, "requestId"> & Pick<FsTransferRequest, "transferId" | "entryId" | "action" | "path">): Promise<FsTransferResult> {
    const host = await this.hosts.get(organizationId, hostId);
    if (!host.capabilities?.includes(FILE_TRANSFER_CAPABILITY)) {
      this.assertReady(hostId);
      throw new AppException("HOST_FILES_TRANSFER_UNSUPPORTED", "Update the agent to transfer folders", 409);
    }
    const result = await this.ask<FsTransferResult>(
      organizationId, hostId,
      (requestId) => ({ type: "fsTransfer", transfer: fsTransferRequestSchema.parse({ ...input, requestId }) }),
      (requestId) => fsTransferResultSchema.parse({ ...input, requestId, error: "FILES_TRANSFER_TIMEOUT" }),
      input.action === "commit" ? 300_000 : CHUNK_TIMEOUT_MS,
    );
    if (result.transferId !== input.transferId || result.entryId !== input.entryId) {
      throw new AppException("FILES_TRANSFER_RESPONSE", "Invalid transfer response", 502);
    }
    if (result.error) throw new AppException(result.error, "The file transfer operation failed", 409);
    return result;
  }

  list(organizationId: string, hostId: string, path: string): Promise<FsDir> {
    return this.ask<FsDir>(organizationId, hostId, (requestId) => ({ type: "fsList", requestId, path }), (requestId) => ({
      requestId,
      path,
      home: "",
      entries: [],
      dropped: 0,
      truncated: false,
      error: "The host did not answer before the deadline",
    }));
  }

  /** `temp` addresses `path` as an absolute path under the temporary folder, as `resolve` named it. */
  read(organizationId: string, hostId: string, path: string, temp = false): Promise<FsFile> {
    return this.ask<FsFile>(organizationId, hostId, (requestId) => ({ type: "fsRead", requestId, path, temp }), (requestId) => ({
      requestId,
      path,
      lines: [],
      binary: false,
      truncated: false,
      bytes: 0,
      error: "The host did not answer before the deadline",
    }));
  }

  /**
   * Which of these printed paths are files, seen from one terminal session.
   *
   * ⚠ THE ANSWER IS RE-KEYED BY POSITION AND CHECKED AGAINST WHAT WAS ASKED. The
   * agent answers in order; an entry whose path is not the one asked at that
   * position is read as null rather than trusted, so a confused or hostile agent
   * cannot attach one candidate's file to another candidate's text.
   *
   * ⚠ GATED BY VERSION AS WELL AS `files`. `hello.capabilities` is closed (an older
   * server refuses a member it does not know), so the first agent that answers
   * `fsResolve` is known by its version. An older agent would ignore the frame and
   * this would wait out the timeout for nothing; it is refused before anything is sent.
   */
  async resolve(organizationId: string, hostId: string, session: string, paths: readonly string[]): Promise<ResolvedPath[]> {
    let late = false;
    const answer = await this.ask<FsResolved>(
      organizationId,
      hostId,
      (requestId): AgentDownstream => ({ type: "fsResolve", requestId, session, paths: [...paths] }),
      (requestId) => {
        late = true;
        return { requestId, entries: [] };
      },
      RESOLVE_TIMEOUT_MS,
      FS_RESOLVE_MIN_AGENT,
    );
    // ⚠ A TIMEOUT IS NOT "NOTHING IS A FILE". The terminal remembers a "no" for each path and decides what a
    // word opens from it; a host that did not answer said nothing, so it is told apart and asked again later.
    if (late) throw new AppException("HOST_FILES_TIMEOUT", "The host did not answer in time", 504);
    return paths.map((path, index) => {
      const entry = answer.entries[index];
      const own = entry && entry.path === path ? entry : null;
      return { path, file: own?.file ?? null, temp: own?.temp ?? null };
    });
  }

  /**
   * One slice of a file, as BYTES.
   *
   * ⚠ THE CALLER LOOPS; THIS DOES NOT. Streaming a whole file from here would
   * mean this service knew about HTTP responses, back-pressure and aborted
   * downloads — it knows about one question and one answer, and the controller
   * that owns the response owns the loop.
   */
  chunk(organizationId: string, hostId: string, path: string, offset: number, length: number, temp = false): Promise<FsChunk> {
    const want = Math.max(0, Math.min(Math.trunc(length), FS_CHUNK_BYTES));
    return this.ask<FsChunk>(
      organizationId,
      hostId,
      (requestId): AgentDownstream => ({ type: "fsGet", requestId, path, temp, offset, length: want }),
      (requestId) => ({
        requestId,
        path,
        offset,
        data: "",
        size: 0,
        eof: true,
        error: "The host did not answer before the deadline",
      }),
      CHUNK_TIMEOUT_MS,
    );
  }

  /**
   * Write one slice of an upload.
   *
   * ⚠ THE CALLER SLICES AND LOOPS, as with `chunk` — and `create` belongs to the
   * FIRST slice only. Setting it on every slice would truncate the file each time
   * and leave a upload containing nothing but its last megabyte, with no error
   * anywhere to say so.
   */
  put(
    organizationId: string,
    hostId: string,
    path: string,
    offset: number,
    data: Buffer,
    create: boolean,
  ): Promise<FsWrote> {
    return this.ask<FsWrote>(
      organizationId,
      hostId,
      (requestId): AgentDownstream => ({
        type: "fsPut",
        requestId,
        path,
        offset,
        data: data.toString("base64"),
        create,
      }),
      (requestId) => ({
        requestId,
        path,
        written: 0,
        size: 0,
        error: "The host did not answer before the deadline",
      }),
      CHUNK_TIMEOUT_MS,
    );
  }

  remove(organizationId: string, hostId: string, path: string, recursive: boolean): Promise<FsRemoved> {
    return this.ask<FsRemoved>(
      organizationId,
      hostId,
      (requestId): AgentDownstream => ({ type: "fsDelete", requestId, path, recursive }),
      (requestId) => ({
        requestId,
        path,
        removed: 0,
        error: "The host did not answer before the deadline",
      }),
      // A recursive delete of a large tree is disk work, not a network round trip.
      CHUNK_TIMEOUT_MS,
    );
  }

  /** Before an agent is called too old: the host's row is written from its hello, so without one that is not known. */
  private assertReady(hostId: string): void {
    if (!this.registry.isReady(hostId)) throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
  }

  private async ask<T extends FsAnswer>(
    organizationId: string,
    hostId: string,
    build: (requestId: string) => AgentDownstream,
    onTimeout: (requestId: string) => T,
    timeoutMs: number = REQUEST_TIMEOUT_MS,
    minAgentVersion?: string,
  ): Promise<T> {
    // Through the scope gate, so this cannot reach a host outside the session's.
    const host = await this.hosts.get(organizationId, hostId);
    if (!host.enabled) throw new AppException("HOST_DISABLED", "This host is disabled", 409);

    /**
     * ⚠ READ THE CAPABILITY, DO NOT ASSUME IT. An agent built before this ignores
     * the frame, and the caller would wait out the timeout for an answer that was
     * never coming. It also means the host HAS a usable home — an account without
     * one announces nothing, and "there is nowhere to browse" is a better sentence
     * than an empty directory.
     */
    if (!host.capabilities?.includes("files")) {
      this.assertReady(hostId);
      throw new AppException(
        "HOST_FILES_UNSUPPORTED",
        "This host's agent cannot browse files yet. Update it from the dashboard.",
        409,
      );
    }
    if (minAgentVersion !== undefined && (compareVersionStrings(host.agentVersion ?? "", minAgentVersion) ?? -1) < 0) {
      this.assertReady(hostId);
      throw new AppException(
        "HOST_FILES_UNSUPPORTED",
        "This host's agent cannot do this yet. Update it from the dashboard.",
        409,
      );
    }

    const inFlight = [...this.pending.values()].filter((entry) => entry.hostId === hostId).length;
    if (inFlight >= MAX_IN_FLIGHT_PER_HOST) {
      throw new AppException("HOST_FILES_BUSY", "Too many file requests are already in flight", 429);
    }

    const requestId = randomUUID();
    const answered = new Promise<T>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        // ⚠ A TIMEOUT IS AN ANSWER, NOT A THROW. The reason travels in the same
        // shape as any other failure so one renderer handles both — the rule
        // `GitTree.error` records: a caller left with nothing reads it as a lost
        // click rather than as a host that did not reply.
        resolve(onTimeout(requestId));
      }, timeoutMs);
      this.pending.set(requestId, { resolve: resolve as (value: FsAnswer) => void, timer, hostId });
    });

    const frame = build(requestId);
    if (!this.registry.sendToHost(hostId, frame)) {
      const waiter = this.pending.get(requestId);
      if (waiter) {
        this.pending.delete(requestId);
        clearTimeout(waiter.timer);
      }
      throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
    }

    this.logger.debug(`Asked ${hostId} for ${frame.type}`);
    return answered;
  }
}
