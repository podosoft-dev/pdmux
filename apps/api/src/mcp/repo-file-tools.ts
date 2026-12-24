import type { DestroyItem, DestroyPlan, PdmuxRepoFileGateway, PdmuxTier } from "@pdmux/mcp";
import type { DiffFile, FsDir, FsEntry } from "@pdmux/protocol";

import type { AgentFilesService } from "../agents/agent-files.service";
import { AppException } from "../common/app-exception";
import { shownPath, wellFormedDeep } from "../common/text-cut";
import type { DetailResponse, GitService } from "../git/git.service";
import type { HostsService } from "../hosts/hosts.service";

/** What these tools need beyond what the fleet gateway already holds. */
export interface FleetRepoFileDeps {
  files: Pick<AgentFilesService, "list" | "chunk" | "put" | "remove">;
  /** Whether the host's agent is connected, so it is worth waiting for what was asked of it. */
  connected: (hostId: string) => boolean;
  /** Replaced by a test; the real one sleeps. */
  wait?: (ms: number) => Promise<void>;
}

type AuditEntry = { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> };

/** How many refs one graph answer carries; the rest are counted. */
export const GRAPH_REFS_MAX = 200;
/** The largest text one write takes, the same as one read answers at most. */
export const WRITE_MAX_BYTES = 256_000;
/** How long a tool waits for the agent to send what the server does not have yet. */
const POLL_MS = 500;
const POLLS = 20;
const PATH_MAX = 1024;
const LABEL_MAX = 200;

/** What is at a path, as far as the host can say. */
type Found =
  | { state: "none" }
  | { state: "folder" }
  /**
   * Something is there, or may be: `as` when the listing has it under another spelling, and `replaces`
   * when the host opened it or lists exactly that name, so a write is known to replace it.
   */
  | { state: "there"; size: number; as: string | null; replaces: boolean }
  | { state: "unknown"; why: string };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Two names that a macOS or Windows host may open as one file. */
const nameKey = (name: string): string => name.normalize("NFC").toLowerCase().replace(/[. ]+$/, "");

function splitPath(path: string): { parent: string; name: string } {
  const slash = path.lastIndexOf("/");
  return { parent: slash < 0 ? "" : path.slice(0, slash), name: path.slice(slash + 1) };
}

/**
 * The path of a write or a delete, which has to be written the one way the agent reads it.
 *
 * ⚠ THE AGENT TRIMS SPACE AND CLEANS THE PATH (`cleanName` in `agent/internal/fs`), and a Windows
 * agent reads `\` as a separator. A path written another way would be looked up as one file and
 * changed as another, so it is refused instead of tidied.
 */
function changePath(path: string): string {
  const refuse = (why: string): never => {
    throw new AppException("FILE_PATH_INVALID", `Give a path relative to the home folder, ${why}`, 400);
  };
  if (path.length === 0) refuse("not an empty one");
  if (path.length > PATH_MAX) refuse(`of at most ${PATH_MAX} characters`);
  if (path.startsWith("/") || path.startsWith("~")) refuse("without a leading / or ~");
  if (path.includes("\\")) refuse("with / between names, not \\");
  if (path.includes("\0") || /^[\s\u0085]|[\s\u0085]$/.test(path)) refuse("without a space or line break at its ends");
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) refuse("without ., .. or an empty name");
  return path;
}

function writeBytes(content: string): Buffer {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > WRITE_MAX_BYTES) {
    throw new AppException("FILE_TOO_LARGE", `The content is ${bytes.length} bytes; one write takes at most ${WRITE_MAX_BYTES}`, 413);
  }
  // A lone surrogate has no bytes: it would be written as another character without a word.
  if (bytes.toString("utf8") !== content) throw new AppException("FILE_CONTENT_INVALID", "The content has a character that cannot be written", 400);
  return bytes;
}

const isContinuation = (byte: number | undefined): boolean => byte !== undefined && (byte & 0xc0) === 0x80;

/** The bytes of a slice that are whole UTF-8 characters: where they start and end in it. */
function wholeCharacters(data: Buffer, fromStart: boolean, more: boolean): { start: number; end: number } {
  let start = 0;
  if (!fromStart) while (start < 3 && isContinuation(data[start])) start += 1;
  let end = data.length;
  if (!more) return { start, end };
  // The last lead byte, at most three continuation bytes back, says how long its character is.
  let lead = end - 1;
  while (lead > start && end - lead < 4 && isContinuation(data[lead])) lead -= 1;
  const first = data[lead] ?? 0;
  const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
  if (lead + length > end) end = lead;
  return { start, end };
}

/** The text of a slice, or null when it is not UTF-8 text. */
function utf8Text(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    // `ignoreBOM` keeps a byte order mark in the text, so that what was read can be written back.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

type BoundedFile = DiffFile & { patchCut?: boolean };

/**
 * The files of a diff with at most `budget.left` bytes of patch lines among them. A patch that does not
 * fit is left out whole and named; the one file a caller asked for is cut instead, and says so.
 */
function boundPatches(files: DiffFile[], budget: { left: number }, only: boolean): { files: BoundedFile[]; leftOut: string[] } {
  const leftOut: string[] = [];
  const bounded = files.map((file): BoundedFile => {
    const sizes = file.lines.map((line) => Buffer.byteLength(line) + 1);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    if (total <= budget.left) {
      budget.left -= total;
      return file;
    }
    if (!only) {
      leftOut.push(file.path);
      return { ...file, lines: [] };
    }
    let kept = 0;
    while (kept < sizes.length && (sizes[kept] ?? 0) <= budget.left) {
      budget.left -= sizes[kept] ?? 0;
      kept += 1;
    }
    return { ...file, lines: file.lines.slice(0, kept), patchCut: true };
  });
  return { files: bounded, leftOut };
}

const ofPath = (path: string | undefined) => (file: DiffFile): boolean => path === undefined || file.path === path || file.oldPath === path;

/**
 * The repositories and the files of a host, for a fleet token: the same services as the REST routes of
 * the Git dock and the file explorer, with the same tiers (`packages/mcp/src/repo-files.ts`).
 *
 * ⚠ TIER, THEN SCOPE, THEN ANYTHING ELSE, so a host of another scope answers HOST_NOT_FOUND whatever
 * else was wrong with the call. Every call that got as far as an answer is audited, reads included,
 * with where it looked and never with what it found or wrote.
 */
export class ApiRepoFileTools implements PdmuxRepoFileGateway {
  constructor(
    private readonly caller: { scope: string; tier: PdmuxTier },
    private readonly deps: {
      hosts: Pick<HostsService, "get">;
      git: Pick<GitService, "graph" | "commitDetail" | "workingDiff" | "commitTree" | "commitBlob">;
      host: FleetRepoFileDeps | null;
      audit: (entry: AuditEntry) => void;
    },
  ) {}

  async repoGraph(hostId: string, repoId: string, limit: number): Promise<unknown> {
    await this.reach(hostId);
    const graph = await this.deps.git.graph(this.scope, hostId, repoId);
    this.record("host_repo_graph", hostId, { repoId });
    const refs = graph.refs.slice(0, GRAPH_REFS_MAX).map(({ kind, name, sha, upstream, ahead, behind, gone }) => ({ kind, name, sha, upstream, ahead, behind, gone }));
    const commits = graph.commits.slice(0, limit);
    return {
      repo: graph.repo,
      refs,
      refsLeftOut: graph.refs.length - refs.length,
      commits,
      commitsLeftOut: graph.commits.length - commits.length,
    };
  }

  async repoTree(hostId: string, repoId: string, sha: string, input: { path: string; maxEntries: number }): Promise<unknown> {
    await this.reach(hostId);
    const answer = await this.collected(hostId, () => this.deps.git.commitTree(this.scope, hostId, repoId, sha));
    this.record("host_repo_tree", hostId, { repoId, sha, path: input.path });
    const tree = answer.detail;
    if (!answer.available || !tree) return this.notYet(hostId, answer.pending);
    if (tree.error) throw new AppException("GIT_READ_FAILED", tree.error, 502);
    const folder = input.path.replace(/\/+$/, "");
    const inside = folder ? tree.entries.filter((entry) => entry.path.startsWith(`${folder}/`)) : tree.entries;
    const entries = inside.slice(0, input.maxEntries);
    return { available: true, sha, entries, leftOut: inside.length - entries.length, dropped: tree.dropped, truncated: tree.truncated };
  }

  async repoCommit(hostId: string, repoId: string, sha: string, input: { path?: string; maxBytes: number }): Promise<unknown> {
    this.assertOperate("read a commit's patch");
    await this.reach(hostId);
    const answer = await this.collected(hostId, () => this.deps.git.commitDetail(this.scope, hostId, repoId, sha));
    this.record("host_repo_commit", hostId, { repoId, sha, ...(input.path === undefined ? {} : { path: input.path }) });
    const detail = answer.detail;
    if (!answer.available || !detail) return this.notYet(hostId, answer.pending);
    const asked = detail.files.filter(ofPath(input.path));
    if (input.path !== undefined && asked.length === 0) {
      throw new AppException("GIT_FILE_NOT_CHANGED", "The commit's answer has no change to that path", 404);
    }
    const { files, leftOut } = boundPatches(asked, { left: input.maxBytes }, input.path !== undefined);
    return { available: true, ...detail, files, patchesLeftOut: leftOut };
  }

  async repoDiff(hostId: string, repoId: string, input: { path?: string; maxBytes: number }): Promise<unknown> {
    this.assertOperate("read a working diff");
    await this.reach(hostId);
    const answer = await this.deps.git.workingDiff(this.scope, hostId, repoId);
    this.record("host_repo_diff", hostId, { repoId, ...(input.path === undefined ? {} : { path: input.path }) });
    const diff = answer.detail;
    if (!answer.available || !diff) return { available: false, note: "No uncommitted changes were collected for this checkout." };
    const budget = { left: input.maxBytes };
    const only = input.path !== undefined;
    const patchesLeftOut: { section: string; path: string }[] = [];
    const section = (name: "staged" | "unstaged" | "untracked"): BoundedFile[] => {
      const bounded = boundPatches(diff[name].filter(ofPath(input.path)), budget, only);
      patchesLeftOut.push(...bounded.leftOut.map((path) => ({ section: name, path })));
      return bounded.files;
    };
    const sections = { staged: section("staged"), unstaged: section("unstaged"), untracked: section("untracked") };
    return { available: true, ...sections, patchesLeftOut, dropped: diff.dropped, truncated: diff.truncated };
  }

  async repoFile(hostId: string, repoId: string, sha: string, input: { path: string; startLine: number; maxLines: number }): Promise<unknown> {
    this.assertOperate("read a repository's file");
    await this.reach(hostId);
    const answer = await this.collected(hostId, () => this.deps.git.commitBlob(this.scope, hostId, repoId, sha, input.path));
    this.record("host_repo_file", hostId, { repoId, sha, path: input.path });
    const blob = answer.detail;
    if (!answer.available || !blob) return this.notYet(hostId, answer.pending);
    if (blob.error) throw new AppException("GIT_READ_FAILED", blob.error, 502);
    const lines = blob.lines.slice(input.startLine - 1, input.startLine - 1 + input.maxLines);
    const next = input.startLine + lines.length;
    return {
      available: true,
      sha,
      path: input.path,
      binary: blob.binary,
      bytes: blob.bytes,
      truncated: blob.truncated,
      startLine: input.startLine,
      lines,
      nextStartLine: lines.length > 0 && next <= blob.lines.length ? next : null,
    };
  }

  async filesList(hostId: string, path: string): Promise<unknown> {
    this.assertOperate("list a host's files");
    await this.reach(hostId);
    if (path.length > PATH_MAX) throw new AppException("FILE_PATH_INVALID", "Invalid file path", 400);
    const dir = await this.files.list(this.scope, hostId, path);
    this.record("host_files_list", hostId, { path }, path || undefined);
    if (dir.error) throw new AppException("FILE_READ_FAILED", dir.error, 502);
    // ⚠ NO COUNT OF WHAT IS MISSING: the agent reads one entry past its limit, so it cannot know one.
    return { path, home: dir.home, entries: dir.entries, truncated: dir.truncated };
  }

  async fileRead(hostId: string, path: string, input: { offset: number; maxBytes: number }): Promise<unknown> {
    this.assertOperate("read a host's file");
    await this.reach(hostId);
    if (path.length === 0 || path.length > PATH_MAX) throw new AppException("FILE_PATH_INVALID", "Invalid file path", 400);
    const piece = await this.files.chunk(this.scope, hostId, path, input.offset, input.maxBytes);
    this.record("host_file_read", hostId, { path, offset: input.offset }, path);
    if (piece.error) throw new AppException("FILE_READ_FAILED", piece.error, 502);
    const data = Buffer.from(piece.data, "base64");
    const more = data.length > 0 && input.offset + data.length < piece.size;
    const { start, end } = wholeCharacters(data, input.offset === 0, more);
    const content = utf8Text(data.subarray(start, end));
    const answer = { path, bytes: piece.size, offset: input.offset + start };
    if (content === null) return { ...answer, binary: true, content: null, nextOffset: null, truncated: false };
    const nextOffset = more ? input.offset + end : null;
    return { ...answer, binary: false, content, nextOffset, truncated: nextOffset !== null };
  }

  async fileWritePlan(hostId: string, path: string, content: string): Promise<DestroyPlan | null> {
    this.assertOperate("write a host's file");
    await this.reach(hostId);
    const target = changePath(path);
    const bytes = writeBytes(content);
    const found = await this.writable(hostId, target);
    if (found.state === "none") return null;
    this.record("host_file_write", hostId, { path, bytes: bytes.length, dryRun: true }, path);
    const item: DestroyItem = { type: "file", label: path };
    const note =
      found.state === "unknown"
        ? `pdmux could not tell whether a file is there (${found.why}); if one is, it is replaced`
        : found.as !== null
          ? `a file named ${found.as} is there, which this host may open as the same one`
          : `its ${found.size} bytes are replaced`;
    item.note = `${note}. The new content is ${bytes.length} bytes: send the same content again with retryWith.`;
    return { willDestroy: [item], reversible: false, retryWith: { hostId, path, confirm: true } };
  }

  async fileWrite(hostId: string, path: string, content: string): Promise<unknown> {
    this.assertOperate("write a host's file");
    await this.reach(hostId);
    const target = changePath(path);
    const bytes = writeBytes(content);
    const found = await this.writable(hostId, target);
    // One slice: `create` empties the file first, and 256,000 bytes fit a slice of the agent's.
    const answer = await this.files.put(this.scope, hostId, target, 0, bytes, true);
    const failure = answer.error ?? (answer.size === bytes.length ? null : `The file is ${answer.size} bytes, not the ${bytes.length} sent`);
    this.record("host_file_write", hostId, { path, bytes: bytes.length, dryRun: false, ...(failure === null ? {} : { failed: true }) }, path);
    if (failure !== null) throw new AppException("FILE_WRITE_FAILED", failure, 502);
    const outcome = found.state === "none" ? { created: true } : found.state === "there" && found.replaces ? { replaced: true } : {};
    return { path, bytes: bytes.length, ...outcome };
  }

  async fileDeletePlan(hostId: string, path: string, recursive: boolean): Promise<DestroyPlan> {
    this.assertOperate("delete a host's file");
    await this.reach(hostId);
    const target = changePath(path);
    const { parent, name } = splitPath(target);
    const dir = await this.files.list(this.scope, hostId, parent);
    const entry = dir.entries.find((candidate) => candidate.name === name);
    if (!entry && !dir.error && !dir.truncated) throw new AppException("FILE_NOT_FOUND", "Nothing is at that path", 404);
    const item = entry ? await this.deletion(hostId, target, entry, recursive) : { type: "unknown", label: path, note: "pdmux could not look at it" };
    this.record("host_file_delete", hostId, { path, recursive, dryRun: true }, path);
    return { willDestroy: [item], reversible: false, retryWith: { hostId, path, recursive, confirm: true } };
  }

  async fileDelete(hostId: string, path: string, recursive: boolean): Promise<unknown> {
    this.assertOperate("delete a host's file");
    await this.reach(hostId);
    const target = changePath(path);
    const answer = await this.files.remove(this.scope, hostId, target, recursive);
    this.record("host_file_delete", hostId, { path, recursive, dryRun: false, removed: answer.removed, ...(answer.error ? { failed: true } : {}) }, path);
    if (answer.error) throw new AppException("FILE_DELETE_FAILED", `${answer.error} (${answer.removed} entries removed)`, 502);
    return { path, removed: answer.removed };
  }

  /** What deleting a listed entry takes with it, in the words of a plan. */
  private async deletion(hostId: string, path: string, entry: FsEntry, recursive: boolean): Promise<DestroyItem> {
    if (entry.symlink) return { type: "symlink", label: path, note: "the link is removed, not what it points at" };
    if (!entry.dir) return { type: "file", label: path, note: `${entry.size} bytes` };
    const inside: FsDir = await this.files.list(this.scope, hostId, path);
    const item: DestroyItem = { type: "folder", label: path };
    if (!inside.error) item.count = inside.entries.length;
    const count = inside.error ? "its entries could not be counted" : `${inside.truncated ? "more than " : ""}${inside.entries.length} entries directly inside`;
    item.note = recursive ? `${count}; they and everything under them are deleted` : `${count}; without recursive: true it is deleted only if it is empty`;
    return item;
  }

  /**
   * What a write to `path` would meet. Both ways of looking are asked: a read by name is what the host
   * itself opens (its own idea of the same name), and the listing shows what a read refuses.
   */
  private async writable(hostId: string, path: string): Promise<Exclude<Found, { state: "folder" }>> {
    const found = await this.find(hostId, path);
    if (found.state === "folder") throw new AppException("FILE_IS_DIRECTORY", "A folder is at that path", 409);
    return found;
  }

  private async find(hostId: string, path: string): Promise<Found> {
    const { parent, name } = splitPath(path);
    const dir = await this.files.list(this.scope, hostId, parent);
    const exact = dir.entries.find((entry) => entry.name === name);
    if (exact?.dir) return { state: "folder" };
    // ⚠ ONE BYTE, NOT NONE: the agent reads a whole megabyte for a length of zero.
    const probe = await this.files.chunk(this.scope, hostId, path, 0, 1);
    const alike = exact ?? dir.entries.find((entry) => nameKey(entry.name) === nameKey(name));
    const as = alike && alike.name !== name ? alike.name : null;
    if (!probe.error) return { state: "there", size: probe.size, as, replaces: true };
    if (alike) return { state: "there", size: alike.size, as, replaces: exact !== undefined };
    if (dir.error) return { state: "unknown", why: `the folder could not be listed: ${dir.error}` };
    if (dir.truncated) return { state: "unknown", why: "the folder has too many entries to list" };
    return { state: "none" };
  }

  /** Asks again while the agent is bringing what the server does not have, for a bounded time. */
  private async collected<T>(hostId: string, ask: () => Promise<DetailResponse<T>>): Promise<DetailResponse<T>> {
    let answer = await ask();
    const wait = this.deps.host?.wait ?? sleep;
    for (let poll = 0; poll < POLLS && !answer.available && answer.pending > 0 && this.connected(hostId); poll += 1) {
      await wait(POLL_MS);
      answer = await ask();
    }
    return answer;
  }

  private notYet(hostId: string, pending: number): { available: false; pending: boolean; note: string } {
    const asked = pending > 0 && this.connected(hostId);
    return {
      available: false,
      pending: asked,
      note: asked
        ? "The host was asked and has not answered yet. Call again in a few seconds."
        : "The server does not have this and the host could not be asked: it is not connected, or it has too many requests waiting.",
    };
  }

  private connected(hostId: string): boolean {
    return this.deps.host?.connected(hostId) ?? false;
  }

  private get files(): FleetRepoFileDeps["files"] {
    if (!this.deps.host) throw new AppException("HOST_FILES_UNAVAILABLE", "This server cannot reach host files here", 503);
    return this.deps.host.files;
  }

  private get scope(): string {
    return this.caller.scope;
  }

  private async reach(hostId: string): Promise<void> {
    await this.deps.hosts.get(this.scope, hostId);
  }

  private record(tool: string, hostId: string, metadata: Record<string, unknown>, label?: string): void {
    // A path is the caller's text: the row must be storable whatever it holds, and the label is indexed, so it is short.
    const shown = label === undefined ? {} : { label: shownPath(label, LABEL_MAX) };
    this.deps.audit({ tool, target: { type: "host", id: hostId, ...shown }, metadata: wellFormedDeep(metadata) });
  }

  /** The second half of the tier rule: it holds if a tool is registered by mistake. */
  private assertOperate(what: string): void {
    if (this.caller.tier === "read") throw Object.assign(new Error(`This token cannot ${what}`), { code: "MCP_TIER_INSUFFICIENT" });
  }
}
