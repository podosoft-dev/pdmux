/**
 * A host's home folder in memory, answering the agent's file frames the way `agent/internal/fs` does:
 * a missing path is an error, `create` truncates, a folder that is not empty is kept without
 * `recursive`, a path out of the home folder and a protected file are refused.
 */

export interface FakeNode {
  dir?: boolean;
  symlink?: boolean;
  data?: Buffer;
}

export interface FakeHostFiles {
  nodes: Map<string, FakeNode>;
  /** Paths the agent lists and will not read, as its own config is. */
  protected: Set<string>;
  /** How many entries one listing holds. */
  entryCap: number;
  answer(frame: Record<string, unknown>): Record<string, unknown>;
  file(path: string, data: string | Buffer): void;
  folder(path: string): void;
  text(path: string): string | null;
}

/** `cleanName` of the agent: trimmed and cleaned, and never out of the home folder. */
function cleanName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed === ".") return ".";
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) throw new Error("path must be relative to the home directory");
  const parts: string[] = [];
  for (const part of trimmed.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) throw new Error("path leaves the home directory");
  }
  return parts.join("/") || ".";
}

const parentOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ".");

export function fakeHostFiles(): FakeHostFiles {
  const nodes = new Map<string, FakeNode>();
  const blocked = new Set<string>();
  const children = (path: string): string[] => [...nodes.keys()].filter((key) => parentOf(key) === path);
  const node = (path: string): FakeNode => {
    const found = path === "." ? { dir: true } : nodes.get(path);
    if (!found) throw new Error(`open ${path}: no such file or directory`);
    return found;
  };

  const handlers: Record<string, (path: string, frame: Record<string, unknown>) => Record<string, unknown>> = {
    fsList: (path) => {
      if (!node(path).dir) throw new Error("not a directory");
      const all = children(path).map((key) => {
        const entry = nodes.get(key) as FakeNode;
        return { name: key.slice(key.lastIndexOf("/") + 1), dir: entry.dir === true, symlink: entry.symlink === true, size: entry.data?.length ?? 0, modified: 1, mode: 0o600 };
      });
      all.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
      const dropped = Math.max(0, Math.min(1, all.length - files.entryCap));
      return { home: "/home/dev", entries: all.slice(0, files.entryCap), dropped, truncated: dropped > 0 };
    },
    fsGet: (path, frame) => {
      if (blocked.has(path)) throw new Error("not available");
      const found = node(path);
      if (found.dir) throw new Error("is a directory");
      const data = found.data ?? Buffer.alloc(0);
      const offset = frame.offset as number;
      // A length of zero reads a whole slice, as the agent does.
      const length = (frame.length as number) || 1_048_576;
      const slice = data.subarray(offset, offset + length);
      return { offset, data: slice.toString("base64"), size: data.length, eof: offset + slice.length >= data.length };
    },
    fsPut: (path, frame) => {
      if (path === "." || nodes.get(path)?.dir) throw new Error(`open ${path}: is a directory`);
      if (!node(parentOf(path)).dir) throw new Error("not a directory");
      const bytes = Buffer.from(frame.data as string, "base64");
      const before = frame.create === true ? Buffer.alloc(0) : (node(path).data ?? Buffer.alloc(0));
      const offset = frame.offset as number;
      const data = Buffer.concat([before.subarray(0, offset), bytes, before.subarray(offset + bytes.length)]);
      nodes.set(path, { data });
      return { written: bytes.length, size: data.length };
    },
    fsDelete: (path, frame) => {
      if (path === ".") throw new Error("refusing to remove the home directory");
      const found = node(path);
      const under = [...nodes.keys()].filter((key) => key.startsWith(`${path}/`));
      if (found.dir && under.length > 0 && frame.recursive !== true) throw new Error(`remove ${path}: directory not empty`);
      for (const key of [...under, path]) nodes.delete(key);
      return { removed: under.length + 1 };
    },
  };

  const empty: Record<string, Record<string, unknown>> = {
    fsList: { home: "", entries: [], dropped: 0, truncated: false },
    fsGet: { offset: 0, data: "", size: 0, eof: true },
    fsPut: { written: 0, size: 0 },
    fsDelete: { removed: 0 },
  };

  const files: FakeHostFiles = {
    nodes,
    protected: blocked,
    entryCap: 1000,
    answer(frame) {
      const type = frame.type as string;
      const asked = { requestId: frame.requestId, path: frame.path };
      try {
        const handler = handlers[type];
        if (!handler) throw new Error(`unknown frame ${type}`);
        return { ...asked, ...handler(cleanName(frame.path as string), frame), error: null };
      } catch (error) {
        return { ...asked, ...empty[type], error: (error as Error).message };
      }
    },
    file(path, data) {
      nodes.set(path, { data: Buffer.from(data) });
    },
    folder(path) {
      nodes.set(path, { dir: true });
    },
    text(path) {
      return nodes.get(path)?.data?.toString("utf8") ?? null;
    },
  };
  return files;
}
