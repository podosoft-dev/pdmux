import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { AgentDownstream, FsTransferEntry, FsTransferRequest } from "@pdmux/protocol";
import { fsDirSchema, fsTransferResultSchema } from "@pdmux/protocol";

import { AgentFilesService } from "../agents/agent-files.service";
import type { AgentRegistryService } from "../agents/agent-registry.service";
import { AppException } from "../common/app-exception";
import type { HostsService } from "../hosts/hosts.service";

/**
 * A host with a real folder for a home, behind the real `AgentFilesService`. It answers as the agent does for the two things a
 * conversation is read with: a listing of the home (`fs.go` `List`) and a transfer's `stat` and `read` (`transfer.go`
 * `transferOperation`, `transferNoLinks`, `transferStat`, `transferRead`), in the same order and with the same codes.
 */
export interface ConversationHost {
  files: AgentFilesService;
  home: string;
  /** Beside the home, where nothing may be read from. */
  outside: string;
  online: boolean;
  /** False is an agent from before transfers. */
  able: boolean;
  /** What the host was asked for, each with its path. */
  asked: string[];
  /** Runs before the host answers a question of that name, as another program on the host would in between. */
  before: ((what: string) => void | Promise<void>) | null;
  put(path: string, text: string): Promise<string>;
}

/** What the agent answers where the host itself fails, with no reason of its own. */
const OTHERWISE = "FILES_TRANSFER_IO";

const open: string[] = [];
export async function cleanConversationHosts(): Promise<void> {
  for (const root of open.splice(0)) await rm(root, { recursive: true, force: true });
}

class Refused extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const STATE = ".pdmux-file-transfers";
const CHUNK = 1_048_576;

function checked(path: string): string {
  if (path === "" || path.length > 1024 || /[\\\0:]/.test(path) || path.startsWith("/")) throw new Refused("FILES_TRANSFER_PATH");
  for (const part of path.split("/")) if (["", ".", "..", STATE].includes(part) || part.startsWith(".pdmux-transfer-")) throw new Refused("FILES_TRANSFER_PATH");
  return path;
}

function missing(error: unknown): boolean {
  return (error as { code?: string }).code === "ENOENT";
}

function noLinks(home: string, path: string, allowMissing: boolean): void {
  const parts = path === "." ? [] : path.split("/");
  for (let index = 0; index < parts.length; index++) {
    let info;
    try {
      info = lstatSync(join(home, ...parts.slice(0, index + 1)));
    } catch (error) {
      if (missing(error) && allowMissing) return;
      throw error;
    }
    if (info.isSymbolicLink()) throw new Refused("FILES_TRANSFER_LINK");
    if (index < parts.length - 1 && !info.isDirectory()) throw new Refused("FILES_TRANSFER_TYPE_CONFLICT");
  }
}

function stat(home: string, path: string): FsTransferEntry {
  try {
    const info = lstatSync(join(home, path), { bigint: true });
    const kind = info.isSymbolicLink() ? "link" : info.isDirectory() ? "directory" : info.isFile() ? "file" : "special";
    return { path, kind, size: kind === "file" ? Number(info.size) : 0, modified: String(info.mtimeNs) };
  } catch (error) {
    if (missing(error)) return { path, kind: "missing", size: 0, modified: "" };
    throw error;
  }
}

function read(home: string, request: FsTransferRequest): { entries: FsTransferEntry[]; data: string; offset: number } {
  noLinks(home, request.path, false);
  const seen = stat(home, request.path);
  if (seen.kind !== "file" || seen.size !== request.size || seen.modified !== request.modified) throw new Refused("FILES_TRANSFER_SOURCE_CHANGED");
  const bytes = Buffer.alloc(Math.min(CHUNK, Math.max(0, request.size - request.offset)));
  const handle = openSync(join(home, request.path), "r");
  try {
    readSync(handle, bytes, 0, bytes.length, request.offset);
  } finally {
    closeSync(handle);
  }
  return { entries: [seen], data: bytes.toString("base64"), offset: request.offset };
}

export async function conversationHost(): Promise<ConversationHost> {
  const root = await mkdtemp(join(tmpdir(), "pdmux-conversation-"));
  open.push(root);
  const home = join(root, "home");
  const outside = join(root, "elsewhere");
  await mkdir(home);
  await mkdir(outside);

  const answer = async (frame: AgentDownstream): Promise<void> => {
    if (frame.type === "fsList") {
      host.asked.push(`list ${frame.path}`);
      const entries = readdirSync(join(home, frame.path), { withFileTypes: true }).map((one) => ({ name: one.name, dir: one.isDirectory(), symlink: one.isSymbolicLink() }));
      host.files.settle(fsDirSchema.parse({ requestId: frame.requestId, path: frame.path, home, entries }));
      return;
    }
    if (frame.type !== "fsTransfer") return;
    const { transfer } = frame;
    host.asked.push(`${transfer.action} ${transfer.path}`);
    const given = { requestId: transfer.requestId, transferId: transfer.transferId, entryId: transfer.entryId };
    await host.before?.(transfer.action);
    try {
      const path = checked(transfer.path);
      if (transfer.action === "read") return host.files.settle(fsTransferResultSchema.parse({ ...given, ...read(home, transfer) }));
      if (transfer.action !== "stat") throw new Refused("FILES_TRANSFER_INVALID");
      noLinks(home, dirname(path), true);
      host.files.settle(fsTransferResultSchema.parse({ ...given, entries: [stat(home, path)] }));
    } catch (error) {
      host.files.settle(fsTransferResultSchema.parse({ ...given, error: error instanceof Refused ? error.code : OTHERWISE }));
    }
  };
  const registry = { isReady: () => host.online, sendToHost: (_hostId: string, frame: AgentDownstream) => (host.online ? (queueMicrotask(() => void answer(frame)), true) : false) } as unknown as AgentRegistryService;
  const hosts = {
    get: async (scope: string, id: string) => {
      if (scope !== host.scope) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      return { id, enabled: true, agentVersion: "0.1.60", capabilities: ["files", ...(host.able ? ["files-transfer-v1"] : [])] };
    },
  } as unknown as HostsService;
  const host: ConversationHost & { scope: string } = {
    files: new AgentFilesService(registry, hosts), home, outside, online: true, able: true, asked: [], before: null, scope: "personal:owner",
    async put(path, text) {
      await mkdir(dirname(join(home, path)), { recursive: true });
      await writeFile(join(home, path), text);
      return join(home, path);
    },
  };
  return host;
}
