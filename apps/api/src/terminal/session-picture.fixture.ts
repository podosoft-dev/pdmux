import { createHash } from "node:crypto";
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import {
  FILE_TRANSFER_CAPABILITY, FS_CAPS, FS_CHUNK_BYTES, fsDirSchema, fsRemovedSchema, fsTransferResultSchema,
  type AgentDownstream, type FsTransferRequest,
} from "@pdmux/protocol";
import { AgentFilesService, type FsAnswer } from "../agents/agent-files.service";
import type { AgentRegistryService } from "../agents/agent-registry.service";
import type { HostsService } from "../hosts/hosts.service";

const sha = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const refuse = (code: string): never => { throw new Error(code); };

type Journal = { path: string; size: number; hashes: string[]; offset: number; committed: boolean };

/**
 * An agent's file frames over a real folder, with the rules of `agent/internal/fs/transfer.go` and `fs.go` that a
 * caller can break: ids are UUIDs; paths stay inside the home; no link anywhere on a transfer's way; a folder is made
 * only by `mkdir`; a slice is 1 MiB unless it is the last, in order, under its own digest; a commit compares the digest
 * of the slices' digests, the size, and never replaces a file; a discard names the path and the size it began with. A
 * listing follows a link to a folder and says which entries are links; a removal unlinks a link and takes no full folder.
 */
export class FakeAgent {
  readonly home = realpathSync(mkdtempSync(join(tmpdir(), "pdmux-picture-home-")));
  readonly frames: AgentDownstream[] = [];
  online = true;
  capabilities: string[] = ["files", FILE_TRANSFER_CAPABILITY];
  /** What a listing says the home is, when it is not the truth. */
  saidHome: string | null = null;
  /** Runs before a frame is worked on; what it returns is the answer's error, "lost" loses the answer. */
  before: (frame: AgentDownstream) => Promise<string | void> | string | void = () => undefined;
  private readonly journals = new Map<string, Journal>();
  private readonly connected = new Set<(hostId: string) => void>();
  files!: AgentFilesService;

  registry(): AgentRegistryService {
    return {
      isReady: () => this.online,
      connectedHostIds: () => (this.online ? this.hostIds : []),
      onHostConnect: (handler: (hostId: string) => void) => { this.connected.add(handler); return () => this.connected.delete(handler); },
      sendToHost: (_hostId: string, frame: AgentDownstream) => {
        if (!this.online) return false;
        this.frames.push(frame);
        void this.answer(frame);
        return true;
      },
    } as unknown as AgentRegistryService;
  }

  hostIds: string[] = [];
  serve(hosts: HostsService): AgentFilesService {
    this.files = new AgentFilesService(this.registry(), hosts);
    return this.files;
  }
  connect(hostId: string): void { this.online = true; for (const handler of this.connected) handler(hostId); }

  path(...parts: string[]): string { return join(this.home, ...parts); }
  /** The frames of one kind: a transfer's action, or the frame's type. */
  asked(kind: string): AgentDownstream[] {
    return this.frames.filter((frame) => (frame.type === "fsTransfer" ? frame.transfer.action : frame.type) === kind);
  }
  close(): void { rmSync(this.home, { recursive: true, force: true }); }

  private async answer(frame: AgentDownstream): Promise<void> {
    const told = await this.before(frame);
    const answer = this.work(frame, typeof told === "string" && told !== "lost" ? told : null);
    if (told !== "lost" && answer) this.files.settle(answer);
  }

  private work(frame: AgentDownstream, error: string | null): FsAnswer | null {
    if (frame.type === "fsTransfer") return this.transfer(frame.transfer, error);
    if (frame.type === "fsList") return this.list(frame.requestId, frame.path, error);
    if (frame.type === "fsDelete") return this.remove(frame.requestId, frame.path, error);
    return null;
  }

  private noLinks(path: string): void {
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index += 1) {
      const facts = lstatSync(this.path(...parts.slice(0, index)), { throwIfNoEntry: false });
      if (!facts) return;
      if (facts.isSymbolicLink()) refuse("FILES_TRANSFER_LINK");
      if (index < parts.length && !facts.isDirectory()) refuse("FILES_TRANSFER_TYPE_CONFLICT");
    }
  }

  private kindOf(path: string): "missing" | "link" | "directory" | "file" | "special" {
    const facts = lstatSync(this.path(path), { throwIfNoEntry: false });
    if (!facts) return "missing";
    if (facts.isSymbolicLink()) return "link";
    return facts.isDirectory() ? "directory" : facts.isFile() ? "file" : "special";
  }

  private transfer(request: FsTransferRequest, error: string | null): FsAnswer {
    const { requestId, transferId, entryId } = request;
    const answer = fsTransferResultSchema.parse({ requestId, transferId, entryId });
    try {
      if (error) refuse(error);
      this.operate(request, answer);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "";
      return { ...answer, error: error ?? (message.startsWith("FILES_TRANSFER_") ? message : "FILES_TRANSFER_IO") };
    }
    return answer;
  }

  private operate(request: FsTransferRequest, answer: ReturnType<typeof fsTransferResultSchema.parse>): void {
    const { transferId, entryId, path, action, size, offset } = request;
    if (!UUID.test(transferId) || !UUID.test(entryId)) refuse("FILES_TRANSFER_INVALID");
    if (path === "" || path.startsWith("/") || /[\\\0:]/.test(path) || path.split("/").some((part) => ["", ".", ".."].includes(part))) refuse("FILES_TRANSFER_PATH");
    this.noLinks(action === "stat" ? dirname(path) : path);
    if (action === "mkdir") {
      if (!["missing", "directory"].includes(this.kindOf(path))) refuse("FILES_TRANSFER_TYPE_CONFLICT");
      mkdirSync(this.path(path), { recursive: true, mode: 0o700 });
      answer.committed = true;
      return;
    }
    if (action === "stat") { answer.entries.push({ path, kind: this.kindOf(path), size: 0, modified: "" }); return; }
    const key = `${transferId}-${entryId}`;
    const part = this.path(dirname(path), `.pdmux-transfer-${key}.part`);
    let journal = this.journals.get(key);
    if (!journal) {
      if (action === "discard") return;
      if (action !== "write" || offset !== 0) return refuse("FILES_TRANSFER_OFFSET");
      journal = { path, size, hashes: [], offset: 0, committed: false };
      this.journals.set(key, journal);
    }
    if (journal.path !== path || journal.size !== size) refuse("FILES_TRANSFER_SOURCE_CHANGED");
    if (action === "discard") { rmSync(part, { force: true }); this.journals.delete(key); return; }
    if (action === "write") {
      const data = Buffer.from(request.data, "base64");
      const last = offset + data.length === size;
      if (data.length > FS_CHUNK_BYTES || offset + data.length > size || (!last && data.length !== FS_CHUNK_BYTES) || offset % FS_CHUNK_BYTES !== 0) refuse("FILES_TRANSFER_CHUNK");
      if (sha(data) !== request.digest) refuse("FILES_TRANSFER_DIGEST");
      if (offset !== journal.offset) refuse("FILES_TRANSFER_OFFSET");
      // No folder is made for it: without one this throws, and the answer is FILES_TRANSFER_IO.
      writeFileSync(part, data, { flag: "a", mode: 0o600 });
      journal.offset += data.length;
      journal.hashes.push(request.digest);
    }
    if (action === "commit") {
      if (journal.offset !== journal.size || request.digest !== sha(journal.hashes.join(""))) refuse("FILES_TRANSFER_DIGEST");
      const there = this.kindOf(path);
      if (there !== "missing") refuse(there === "file" ? "FILES_TRANSFER_CONFLICT" : "FILES_TRANSFER_TYPE_CONFLICT");
      linkSync(part, this.path(path));
      unlinkSync(part);
      journal.committed = true;
    }
    answer.offset = journal.offset;
    answer.committed = journal.committed;
  }

  private list(requestId: string, path: string, error: string | null): FsAnswer {
    const answer = fsDirSchema.parse({ requestId, path, home: this.saidHome ?? this.home });
    if (error || !existsSync(this.path(path))) return { ...answer, error: error ?? `openat ${path}: no such file or directory` };
    const entries = readdirSync(this.path(path), { withFileTypes: true }).map((entry) => {
      const facts = lstatSync(this.path(path, entry.name));
      return { name: entry.name, dir: entry.isDirectory(), symlink: entry.isSymbolicLink(), size: facts.size, modified: 0, mode: facts.mode & 0o777 };
    });
    return { ...answer, entries: entries.slice(0, FS_CAPS.maxEntries), truncated: entries.length > FS_CAPS.maxEntries };
  }

  private remove(requestId: string, path: string, error: string | null): FsAnswer {
    const answer = fsRemovedSchema.parse({ requestId, path });
    const facts = lstatSync(this.path(path), { throwIfNoEntry: false });
    if (error || !facts) return { ...answer, error: error ?? `unlinkat ${path}: no such file or directory` };
    try {
      if (facts.isDirectory()) rmdirSync(this.path(path));
      else unlinkSync(this.path(path));
    } catch {
      return { ...answer, error: `unlinkat ${path}: directory not empty` };
    }
    return { ...answer, removed: 1 };
  }
}

/** A host's row as the files service reads it. */
export const hostRow = (agent: FakeAgent, row: { id: string; organizationId: string; enabled: boolean }) => ({ ...row, capabilities: agent.capabilities });

const chunk = (type: string, data: Uint8Array): Buffer => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
};

/** A PNG every decoder opens: grey, `width` by `height`, and `extra` in a chunk of its own. */
export function png(width: number, height: number, extra: Uint8Array = new Uint8Array()): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const rows = Buffer.alloc((width + 1) * height);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), ...(extra.length > 0 ? [chunk("tEXt", extra)] : []), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array()),
  ]);
}

/** A PNG of exactly `size` bytes. */
export function pngOf(size: number): Buffer {
  const bare = png(4, 3).length + 12;
  const extra = Buffer.alloc(size - bare, "pdmux ");
  return png(4, 3, extra);
}

/** The same PNG with a header that claims another size. */
export function pngClaiming(width: number, height: number): Buffer {
  const picture = png(4, 3);
  picture.writeUInt32BE(width, 16);
  picture.writeUInt32BE(height, 20);
  return picture;
}

/** A 1 by 1 JPEG an encoder made, with the size in its frame header set to 640 by 480. */
export const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);
const frame = JPEG.indexOf(Buffer.from([0xff, 0xc2]));
JPEG.writeUInt16BE(480, frame + 5);
JPEG.writeUInt16BE(640, frame + 7);

/**
 * The JPEG with EXIF made to hold a reader up: each of 200 entries points to one directory, and each of the 200 entries
 * there says it is 5,000 bytes long. 200 million steps in 5 KB.
 */
export function jpegOfEndlessExif(): Buffer {
  const entry = (tag: number, format: number, count: number, value: number): Buffer => {
    const out = Buffer.alloc(12);
    out.writeUInt16BE(tag, 0);
    out.writeUInt16BE(format, 2);
    out.writeUInt32BE(count, 4);
    out.writeUInt32BE(value, 8);
    return out;
  };
  const directory = (one: Buffer): Buffer => Buffer.concat([Buffer.from([0, 200]), ...Array.from({ length: 200 }, () => one), Buffer.alloc(4)]);
  const first = directory(entry(0x8769, 4, 1, 8 + 2 + 200 * 12 + 4));
  const tiff = Buffer.concat([Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8]), first, directory(entry(1, 1, 5000, 0)), Buffer.alloc(400)]);
  const segment = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 0]), Buffer.from("Exif\0\0", "latin1"), tiff]);
  segment.writeUInt16BE(segment.length - 2, 2);
  return Buffer.concat([JPEG.subarray(0, 2), segment, JPEG.subarray(2)]);
}

/** Two 1 by 1 WebPs encoders made, lossy and lossless: their sizes stand in different places. */
export const WEBP = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
export const WEBP_LOSSLESS = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");

/** The first bytes of a photo stored as HEIC. */
export const HEIC = Buffer.concat([Buffer.from("AAAAHGZ0eXBtaWYxAAAAAG1pZjFoZWljaGV2YwAAA5ltZXRh", "base64"), Buffer.alloc(2048)]);

export const readStored = (path: string): { bytes: Buffer; mode: number } => ({ bytes: readFileSync(path), mode: lstatSync(path).mode & 0o777 });

/** Waits until `check` holds; what runs after an answer has no promise to wait for. */
export async function eventually(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("It did not happen within 2 seconds");
}
