/**
 * Hosts whose home folders are a map in memory, for the specs about what `issue.get` saves and what is removed again.
 *
 * ⚠ THEY REFUSE WHAT THE AGENT AND THE SERVER'S FILE SERVICES REFUSE. A file whose folder was not made first is not written, a
 * file that is there is not replaced, a folder with something in it is not removed unless the request says so, a missing name
 * is an error in words, and a host that is off, away or of another organization throws, as `AgentFilesService` does.
 */
import { createHash, randomUUID } from "node:crypto";

import type { ExecResult } from "@pdmux/protocol";

import type { AuditEntry } from "../audit/audit-events";
import { AppException } from "../common/app-exception";
import type { EgressRequest, EgressResponse } from "../http-connections/http-egress";
import type { HostView } from "../hosts/host-view";
import { engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import type { EngineDependencies } from "./workflow-engine";

export const BUILD = "22222222-2222-4222-8222-222222222222";
export const OTHER_ORG_HOST = "33333333-3333-4333-8333-333333333333";

const sha = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
const above = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

export class FakeHost {
  organizationId = ORG;
  tags = ["build"];
  enabled = true;
  online = true;
  /** Connected, and never answers a file request: the service answers for it at its deadline. */
  silent = false;
  /** How many more files it removes before its connection drops; null never drops. */
  dropsAfter: number | null = null;
  /** The most entries one listing holds. */
  listMax = 1_000;
  home = "/home/work";
  capabilities = ["files", "files-transfer-v1"];
  /** Every file by its path under the home; a folder is null. */
  readonly tree = new Map<string, Buffer | null>();
  /** Links by their path, to where they lead. A path through one is followed, and a listing says that it is one: as the agent does. */
  readonly links = new Map<string, string>();
  readonly removed: Array<{ path: string; recursive: boolean }> = [];
  constructor(readonly id: string, readonly label: string) {}

  files(): string[] {
    return [...this.tree].filter(([, data]) => data !== null).map(([path]) => path).sort();
  }
  folders(): string[] {
    return [...this.tree].filter(([, data]) => data === null).map(([path]) => path).sort();
  }
  text(path: string): string {
    return this.tree.get(path)?.toString("utf8") ?? "";
  }
  /** The path itself, with every link on the way followed. */
  follow(path: string): string {
    for (const [link, to] of this.links) if (path === link || path.startsWith(`${link}/`)) return this.follow(`${to}${path.slice(link.length)}`);
    return path;
  }
  put(path: string, text: string): void {
    for (let folder = above(path); folder !== ""; folder = above(folder)) this.tree.set(folder, null);
    this.tree.set(path, Buffer.from(text));
  }
}

export interface SaveFlow extends EngineRun {
  host: FakeHost;
  other: FakeHost;
  /** The issue's attachments as Jira lists them, and what their addresses answer. */
  attach(filename: string, text: string): void;
  commands: Array<{ hostId: string; command: string; args: string[]; cwd: string | null; stdin: string }>;
  audits: AuditEntry[];
  asked: string[];
  /** Moves the clock and runs what is due. */
  pass(ms: number): Promise<void>;
  output(runId: string, nodeId?: string): Promise<Json>;
  saved(runId: string, nodeId?: string): Promise<Json>;
}

export async function saveFlow(extra: Partial<EngineDependencies> = {}): Promise<SaveFlow> {
  const host = new FakeHost(BUILD, "build-2");
  const other = new FakeHost(OTHER_ORG_HOST, "elsewhere");
  other.organizationId = "personal:somebody-else";
  const hosts = new Map([[host.id, host], [other.id, other]]);
  const audits: AuditEntry[] = [];
  const asked: string[] = [];
  const commands: SaveFlow["commands"] = [];
  const attachments: Array<{ id: string; filename: string; text: string }> = [];
  /** The host a file request reaches, or what the service throws. */
  const reach = (organizationId: string, hostId: string): FakeHost => {
    const found = hosts.get(hostId);
    if (!found || found.organizationId !== organizationId) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    if (!found.enabled) throw new AppException("HOST_DISABLED", "This host is disabled", 409);
    if (!found.capabilities.includes("files")) throw new AppException("HOST_FILES_UNSUPPORTED", "This host's agent cannot browse files yet", 409);
    if (!found.online) throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
    return found;
  };
  const late = "The host did not answer before the deadline";
  const files = {
    list: async (organizationId: string, hostId: string, path: string) => {
      const at = reach(organizationId, hostId);
      const answer = { requestId: randomUUID(), path, home: at.home, entries: [] as Json[], dropped: 0, truncated: false, error: null as string | null };
      if (at.silent) return { ...answer, home: "", error: late };
      const real = at.follow(path);
      if (real !== "" && at.tree.get(real) !== null) return { ...answer, error: `openat ${path}: no such file or directory` };
      const here = (name: string): boolean => name !== "" && above(name) === real;
      const entry = (name: string, dir: boolean, symlink: boolean, size: number): Json => ({ name: name.slice(real === "" ? 0 : real.length + 1), dir, symlink, size, modified: 0, mode: 0 });
      const entries = [
        ...[...at.tree].filter(([name]) => here(name)).map(([name, data]) => entry(name, data === null, false, data?.length ?? 4_096)),
        ...[...at.links].filter(([name]) => here(name)).map(([name, to]) => entry(name, false, true, to.length)),
      ];
      return { ...answer, entries: entries.slice(0, at.listMax), truncated: entries.length > at.listMax, dropped: Math.max(0, entries.length - at.listMax) };
    },
    remove: async (organizationId: string, hostId: string, path: string, recursive: boolean) => {
      const at = reach(organizationId, hostId);
      const answer = { requestId: randomUUID(), path, removed: 0, error: null as string | null };
      if (at.silent) return { ...answer, error: late };
      if (at.dropsAfter === 0) {
        at.online = false;
        throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
      }
      if (at.dropsAfter !== null) at.dropsAfter -= 1;
      at.removed.push({ path, recursive });
      if (path === "") return { ...answer, error: "refusing to remove the home directory" };
      // The way to it is followed, the thing itself is not: a link is taken away as a link.
      const real = `${at.follow(above(path))}/${path.slice(above(path).length).replace(/^\//, "")}`.replace(/^\//, "");
      if (at.links.delete(real)) return { ...answer, removed: 1 };
      if (!at.tree.has(real)) return { ...answer, error: `lstatat ${path}: no such file or directory` };
      const inside = [...at.tree.keys(), ...at.links.keys()].filter((name) => name.startsWith(`${real}/`));
      if (inside.length > 0 && !recursive) return { ...answer, error: `unlinkat ${path}: directory not empty` };
      for (const name of [...inside, real]) at.tree.delete(name);
      return { ...answer, removed: inside.length + 1 };
    },
  } as unknown as NonNullable<EngineDependencies["savedFiles"]>;

  interface Item { id: string; path: string; kind: string; size: number; fingerprint: string }
  const jobs = new Map<string, { items: Map<string, Item>; chunks: Map<string, Buffer[]> }>();
  const transfers = {
    create: async (owner: { organizationId: string; hostId: string }, input: { id: string }) => {
      reach(owner.organizationId, owner.hostId);
      jobs.set(input.id, { items: new Map(), chunks: new Map() });
    },
    manifest: async (_owner: unknown, id: string, items: Item[]) => { for (const item of items) jobs.get(id)?.items.set(item.id, item); },
    control: async () => undefined,
    get: async () => ({ state: "running" }),
    chunk: async (owner: { organizationId: string; hostId: string }, id: string, entry: string, _offset: number, digest: string, data: Uint8Array) => {
      const at = reach(owner.organizationId, owner.hostId);
      const job = jobs.get(id);
      const item = job?.items.get(entry);
      if (!job || !item || at.tree.get(above(item.path)) !== null) throw new AppException("FILES_TRANSFER_IO", "the folder is not there", 500);
      if (at.tree.has(item.path)) throw new AppException("FILES_TRANSFER_CONFLICT", "exists", 409);
      if (digest !== sha(data)) throw new AppException("FILES_TRANSFER_DIGEST", "the chunk digest is wrong", 400);
      if (data.byteLength > 0) job.chunks.set(entry, [...(job.chunks.get(entry) ?? []), Buffer.from(data)]);
    },
    commit: async (owner: { organizationId: string; hostId: string }, id: string, entry: string) => {
      const at = reach(owner.organizationId, owner.hostId);
      const job = jobs.get(id);
      const item = job?.items.get(entry);
      if (!job || !item) return;
      if (item.kind === "directory") {
        for (let folder = item.path; folder !== ""; folder = above(folder)) at.tree.set(folder, null);
        return;
      }
      const chunks = job.chunks.get(entry) ?? [];
      if (item.fingerprint !== sha(chunks.map(sha).join(""))) throw new AppException("FILES_TRANSFER_DIGEST", "the file digest is wrong", 400);
      at.tree.set(item.path, Buffer.concat(chunks));
    },
  } as unknown as NonNullable<EngineDependencies["transfers"]>;

  const view = (at: FakeHost): HostView => ({
    id: at.id, label: at.label, online: at.online, enabled: at.enabled, tags: at.tags, agentVersion: "0.1.50", capabilities: at.capabilities,
    resource: { cpuPct: 5, memPct: 20, load1: 0.1 },
    sessions: [{ name: "w1", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: { state: "shell", source: "process" }, automation: { enabled: true, enabledFrom: "session", lease: null, pending: null } }],
  }) as unknown as HostView;

  const jira = { id: randomUUID(), name: "jira", kind: "jira", deployment: "cloud", siteUrl: null, methods: ["GET", "POST", "PUT"], headers: {}, internal: false, target: { origin: "https://acme.atlassian.net", basePath: "" } };
  const reply = (status: number, type: string, body: string): EgressResponse => ({ status, headers: { "content-type": type }, body: Buffer.from(body), truncated: false, address: "203.0.113.1" });

  const e = await engineRun({
    savedFiles: files,
    transfers,
    audit: (entry) => void audits.push(entry),
    hosts: {
      list: async (organizationId) => [...hosts.values()].filter((at) => at.organizationId === organizationId).map(view),
      getView: async (organizationId, id) => {
        const at = hosts.get(id);
        if (!at || at.organizationId !== organizationId) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return view(at);
      },
      getById: async (id) => hosts.get(id) ?? null,
      heartbeatReceivedAt: () => Date.now(),
    },
    connections: { resolve: async (_organizationId, name) => (name === "jira" ? (jira as never) : null) },
    http: async (request: EgressRequest) => {
      const path = request.url.pathname;
      asked.push(`${request.method} ${path}`);
      const content = /\/attachment\/content\/(\d+)$/.exec(path);
      if (content) {
        const found = attachments.find((each) => each.id === content[1]);
        return found ? reply(200, "text/plain", found.text) : reply(404, "application/json", "{}");
      }
      const key = /\/issue\/([A-Z]+-\d+)$/.exec(path)?.[1];
      if (!key) return reply(404, "application/json", "{}");
      const wanted = (request.url.searchParams.get("fields") ?? "").split(",");
      const fields: Json = {
        summary: `Title of ${key}`, description: null, labels: [], status: { name: "To Do" }, reporter: { displayName: "Ana" }, created: "2026-12-15T00:00:00.000+0000", updated: "2026-12-15T00:00:00.000+0000", assignee: null,
        attachment: attachments.map((each) => ({ id: each.id, filename: each.filename, size: Buffer.byteLength(each.text), mimeType: "text/plain", content: `https://acme.atlassian.net/rest/api/3/attachment/content/${each.id}` })),
      };
      return reply(200, "application/json", JSON.stringify({ id: "1", key, fields: Object.fromEntries(wanted.filter((name) => name in fields).map((name) => [name, fields[name]])) }));
    },
    exec: {
      run: async (_organizationId, hostId, input) => {
        commands.push({ hostId, command: input.command, args: input.args ?? [], cwd: input.cwd ?? null, stdin: input.stdin ?? "" });
        const at = hosts.get(hostId);
        // A command starts in a folder that is there, or it does not start: the agent says `chdir …: no such file or directory`.
        const there = input.cwd === undefined || (at !== undefined && input.cwd.startsWith(`${at.home}/`) && at.tree.get(input.cwd.slice(at.home.length + 1)) === null);
        const ok = { commandId: "c", exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" };
        if (!there) return { ...ok, exitCode: -1, code: "EXEC_FAILED", message: `chdir ${input.cwd}: no such file or directory` } as unknown as ExecResult;
        return { ...ok, ...e.answers.get(input.command) } as unknown as ExecResult;
      },
    },
    ...extra,
  });
  const made: SaveFlow = {
    ...e, host, other, audits, asked, commands,
    // `settle` is the engine fixture's own and reads this there.
    get held() {
      return e.held;
    },
    set held(value) {
      e.held = value;
    },
    attach: (filename, text) => void attachments.push({ id: String(10_001 + attachments.length), filename, text }),
    async pass(ms) {
      e.clock.now += ms;
      await e.settle();
    },
    async output(runId, nodeId = "read") {
      return ((await e.steps(runId)).get(nodeId)?.output ?? {}) as Json;
    },
    async saved(runId, nodeId = "read") {
      return ((await made.output(runId, nodeId)).saved ?? {}) as Json;
    },
  };
  return made;
}

/** An `issue.get` named `read` that saves to the host by its id; `config` replaces what it gives. */
export const reads = (save: Json = {}, config: Json = {}): Json => ({ id: "read", type: "issue.get", config: { connection: "jira", issue: "OPS-1", comments: 0, hostId: BUILD, save, ...config } });

/** A flow of `read` and then `nodes` one after another. */
export function saving(save: Json = {}, nodes: Json[] = [], extra: Json = {}, config: Json = {}): Json {
  const all = [reads(save, config), ...nodes];
  const names = ["start", ...all.map((node) => String(node.id))];
  return flow(all, names.slice(1).map((name, index): [string, string] => [names[index] ?? "start", name]), extra);
}

/** A save whose files go once the run has succeeded. */
export const KEEP = { folder: "work/one", attachments: true, keep: "untilSucceeded" };
export const command = (id: string): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id } });

/** A flow whose issue has two attachments: a save of it is three files. */
export async function attached(): Promise<SaveFlow> {
  const e = await saveFlow();
  e.attach("log.txt", "a log");
  e.attach("shot.txt", "a longer shot");
  return e;
}

/** What the audit says of removals: ids and counts, never a folder or a name. */
export const told = (e: SaveFlow): Array<[string, unknown]> => e.audits.filter((entry) => entry.action.startsWith("workflow.saved.")).map((entry) => [entry.action, entry.metadata]);
