import { describe, expect, it, vi } from "vitest";
import type { TerminalSlot } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { FileLinkResolver, FileLinkUnanswered, FileViewerState, missingOnHost, sessionRef } from "../src/lib/dashboard/file-links.svelte";
import type { HostView } from "../src/lib/dashboard/types";
import type { FsFileView } from "../src/lib/dashboard/types";

const slot = (over: Partial<TerminalSlot> = {}): TerminalSlot => ({ id: "s1", hostId: "h1", kind: "attach", session: "main", ...over });
const own = slot({ backend: "tmux", tmuxId: "$7" });
const host = (over: Partial<HostView> = {}): HostView => ({ id: "h1", capabilities: ["files"], agentVersion: "0.1.45", ...over }) as HostView;

describe("[TC-PDFILE-048] the web asks a host about printed paths once per question", () => {
  it("names the session by its engine id, never by its name", () => {
    expect(sessionRef(slot({ backend: "native", sessionId: "4f1c-uuid" }))).toBe("4f1c-uuid");
    expect(sessionRef(slot({ backend: "tmux", tmuxId: "$3" }))).toBe("$3");
    expect(sessionRef(slot())).toBeNull();
    expect(sessionRef(slot({ kind: "shell", session: null }))).toBeNull();
  });

  it("sends the paths and maps the answer back in order", async () => {
    const resolve = vi.fn(async (_host: string, _session: string, paths: readonly string[]) => ({
      entries: paths.map((path) => ({ path, file: path === "src/a.ts" ? "proj/src/a.ts" : null })),
    }));
    const resolver = new FileLinkResolver(() => host(), { resolve });
    expect(await resolver.resolve(slot({ sessionId: "u1" }), ["src/a.ts", "nope.ts"])).toEqual(["proj/src/a.ts", null]);
    expect(resolve).toHaveBeenCalledWith("h1", "u1", ["src/a.ts", "nope.ts"]);
  });

  it("does not ask a host whose agent refused until its agent version changes", async () => {
    let version = "0.1.45";
    const resolve = vi.fn(async () => {
      throw new ApiError("HOST_FILES_UNSUPPORTED", "too old", 409);
    });
    const resolver = new FileLinkResolver(() => host({ agentVersion: version }), { resolve });
    expect(await resolver.resolve(own, ["a.ts"])).toEqual([null]);
    expect(await resolver.resolve(own, ["b.ts"])).toEqual([null]);
    expect(resolve).toHaveBeenCalledTimes(1);
    version = "0.1.46";
    await resolver.resolve(own, ["c.ts"]);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("keeps asking after an ordinary failure", async () => {
    const resolve = vi.fn(async () => {
      throw new ApiError("HOST_OFFLINE", "offline", 409);
    });
    const resolver = new FileLinkResolver(() => host(), { resolve });
    await expect(resolver.resolve(own, ["a.ts"])).rejects.toBeInstanceOf(FileLinkUnanswered);
    await expect(resolver.resolve(own, ["a.ts"])).rejects.toBeInstanceOf(FileLinkUnanswered);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("leaves a busy host alone for at least its Retry-After, and every host on the user budget", async () => {
    let now = 0;
    let code = "HOST_FILES_BUSY";
    const resolve = vi.fn(async () => {
      throw new ApiError(code, "busy", 429, undefined, 60);
    });
    const resolver = new FileLinkResolver(() => host(), { resolve }, () => now);
    const unanswered = (other = own): Promise<unknown> => expect(resolver.resolve(other, ["a.ts"])).rejects.toBeInstanceOf(FileLinkUnanswered);
    await unanswered();
    now = 59_000;
    await unanswered();
    expect(resolve).toHaveBeenCalledTimes(1);
    await unanswered({ ...own, hostId: "h2" });
    expect(resolve).toHaveBeenCalledTimes(2);
    now = 61_000;
    code = "RATE_LIMIT_EXCEEDED";
    await unanswered();
    expect(resolve).toHaveBeenCalledTimes(3);
    await unanswered({ ...own, hostId: "h2" });
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it("[TC-PDFILE-068] never answers \"no file\" for a question that was not answered", async () => {
    for (const cause of [new ApiError("HOST_FILES_BUSY", "busy", 429), new ApiError("RATE_LIMIT_EXCEEDED", "budget", 429), new ApiError("HOST_FILES_TIMEOUT", "late", 504), new TypeError("fetch failed")]) {
      const resolver = new FileLinkResolver(() => host(), { resolve: vi.fn(async () => { throw cause; }) });
      await expect(resolver.resolve(own, ["a.ts"]), String(cause)).rejects.toBeInstanceOf(FileLinkUnanswered);
    }
  });

  it("asks nothing for a host without the files capability or a pane without a session", async () => {
    const resolve = vi.fn();
    expect(await new FileLinkResolver(() => host({ capabilities: [] }), { resolve }).resolve(own, ["a.ts"])).toEqual([null]);
    expect(await new FileLinkResolver(() => host(), { resolve }).resolve(slot(), ["a.ts"])).toEqual([null]);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("[TC-PDFILE-049] the viewer tells a file that went away from one it could not read", () => {
  const failed = (path: string): FsFileView => ({ path, lines: [], binary: false, truncated: false, bytes: 0, error: "no such file" });
  const api = (names: string[]) => ({
    read: vi.fn(async (_host: string, path: string) => failed(path)),
    url: (_host: string, path: string) => `/api/x?path=${path}`,
    list: vi.fn(async () => ({ path: "src", entries: names.map((name) => ({ name, dir: false, symlink: false, size: 0, modified: 0, mode: 0 })), dropped: 0, truncated: false, error: null })),
  });

  it("says gone when the directory no longer lists the file", async () => {
    const viewer = new FileViewerState(api(["other.ts"]) as never);
    viewer.show("h1", { file: "src/a.ts", line: 3 });
    await vi.waitFor(() => expect(viewer.gone).toBe(true));
    expect(viewer.open).toBe(true);
  });

  it("says could not read when the file is still listed", async () => {
    const viewer = new FileViewerState(api(["a.ts"]) as never);
    viewer.show("h1", { file: "src/a.ts" });
    await vi.waitFor(() => expect(viewer.loader.file?.error).toBe("no such file"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(viewer.gone).toBe(false);
  });

  it("replaces what it shows when another link opens", async () => {
    const viewer = new FileViewerState(api(["a.ts", "b.ts"]) as never);
    viewer.show("h1", { file: "src/a.ts" });
    viewer.show("h1", { file: "src/b.ts", line: 9 });
    expect(viewer.target).toEqual({ file: "src/b.ts", line: 9 });
    expect(viewer.loader.preview?.path).toBe("src/b.ts");
  });
});

/**
 * What the content and listing routes really answer (dev stack, agent 0.1.45, 2026-12-13, read as
 * the e2e account through the web). Everything is 200 with an `error` sentence from the host; no
 * code says "missing", so the viewer never reads the sentence and asks the listing instead.
 */
const REAL = {
  readMissing: { requestId: "r1", path: "links/nope.ts", lines: [], binary: false, truncated: false, bytes: 0, error: "openat links/nope.ts: no such file or directory" },
  readDirectory: { requestId: "r2", path: "links/src", lines: [], binary: false, truncated: false, bytes: 0, error: "is a directory" },
  readDenied: { requestId: "r3", path: "links/locked.ts", lines: [], binary: false, truncated: false, bytes: 0, error: "openat links/locked.ts: permission denied" },
  readMissingFolder: { requestId: "r4", path: "nodir/x.ts", lines: [], binary: false, truncated: false, bytes: 0, error: "openat nodir/x.ts: no such file or directory" },
  listMissingFolder: { requestId: "l1", path: "nodir", home: "/home/e2e", entries: [], dropped: 0, truncated: false, error: "openat nodir: no such file or directory" },
  listFile: { requestId: "l2", path: "links/README.md", home: "/home/e2e", entries: [], dropped: 0, truncated: false, error: "readdirent /home/e2e/links/README.md: not a directory" },
};
const entry = (name: string, dir = false) => ({ name, dir, symlink: false, size: 0, modified: 0, mode: 0o644 });
const listing = (path: string, names: [string, boolean?][], over: object = {}) => ({ requestId: "l", path, home: "/home/e2e", entries: names.map(([name, dir]) => entry(name, dir)), dropped: 0, truncated: false, error: null, ...over });

/** A host with `links/` (src/, README.md, locked.ts) in its home, answering in the real shapes. */
const realHost = (over: Record<string, object> = {}) => {
  const dirs: Record<string, object> = {
    "": listing("", [["links", true]]),
    links: listing("links", [["src", true], ["README.md"], ["locked.ts"]]),
    nodir: REAL.listMissingFolder,
    ...over,
  };
  const reads: Record<string, object> = {
    "links/nope.ts": REAL.readMissing,
    "links/src": REAL.readDirectory,
    "links/locked.ts": REAL.readDenied,
    "nodir/x.ts": REAL.readMissingFolder,
  };
  return {
    list: vi.fn(async (_host: string, path: string) => dirs[path] ?? REAL.listFile),
    read: vi.fn(async (_host: string, path: string) => reads[path]),
    url: (_host: string, path: string) => `/api/x?path=${path}`,
  };
};

describe("[TC-PDFILE-053] the gone state follows what the routes really answer", () => {
  it("a missing file in a folder that lists is gone", async () => {
    expect(await missingOnHost(realHost() as never, "h1", "links/nope.ts")).toBe(true);
  });

  it("a file whose folder went too is gone, found from the nearest folder that lists", async () => {
    const host = realHost();
    expect(await missingOnHost(host as never, "h1", "nodir/x.ts")).toBe(true);
    expect(host.list.mock.calls.map((call) => call[1])).toEqual(["nodir", ""]);
  });

  it("a directory and an unreadable file are there: could not read", async () => {
    expect(await missingOnHost(realHost() as never, "h1", "links/src")).toBe(false);
    expect(await missingOnHost(realHost() as never, "h1", "links/locked.ts")).toBe(false);
  });

  it("a listing cut short or a request that failed says nothing", async () => {
    expect(await missingOnHost(realHost({ links: listing("links", [["src", true]], { truncated: true }) }) as never, "h1", "links/nope.ts")).toBe(false);
    const failing = { list: vi.fn(async () => { throw new ApiError("HOST_OFFLINE", "offline", 409); }) };
    expect(await missingOnHost(failing as never, "h1", "links/nope.ts")).toBe(false);
  });

  it("the viewer shows gone for a missing file and could-not-read for a directory", async () => {
    const missing = new FileViewerState(realHost() as never);
    missing.show("h1", { file: "links/nope.ts" });
    await vi.waitFor(() => expect(missing.gone).toBe(true));
    const directory = new FileViewerState(realHost() as never);
    directory.show("h1", { file: "links/src" });
    await vi.waitFor(() => expect(directory.loader.file?.error).toBe("is a directory"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(directory.gone).toBe(false);
  });
});

describe("[TC-PDWEB-158] a file under the temporary folder is asked, read and downloaded as one", () => {
  it("answers a temp path as `{ temp }`, a home file as a string, and never believes a relative temp", async () => {
    const resolve = vi.fn(async (_host: string, _session: string, paths: readonly string[]) => ({
      entries: [
        { path: paths[0] ?? "", file: null, temp: "/tmp/s/a.md" },
        { path: paths[1] ?? "", file: "proj/b.md", temp: "/tmp/s/b.md" },
        { path: paths[2] ?? "", file: null, temp: "relative/c.md" },
        // An older server sends no `temp`.
        { path: paths[3] ?? "", file: null },
      ],
    }));
    const resolver = new FileLinkResolver(() => host(), { resolve });
    expect(await resolver.resolve(own, ["/tmp/s/a.md", "b.md", "c.md", "/tmp/s/d.md"])).toEqual([{ temp: "/tmp/s/a.md" }, "proj/b.md", null, null]);
  });

  it("reads and links a temp file with the temp flag, and never lists the home to call it gone", async () => {
    const read = vi.fn(async (_host: string, path: string, _temp?: boolean) => ({ path, lines: [], binary: false, truncated: false, bytes: 0, error: "denied" }) as FsFileView);
    const url = vi.fn((_host: string, path: string, _inline?: boolean, temp?: boolean) => `/u?${path}${temp ? "&root=temp" : ""}`);
    const list = vi.fn(async () => { throw new Error("must not list"); });
    const viewer = new FileViewerState({ read, url, list } as never);
    viewer.show("h1", { file: "/tmp/s/a.md", temp: true });
    await vi.waitFor(() => expect(viewer.loader.file?.error).toBe("denied"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(read.mock.calls[0]).toEqual(["h1", "/tmp/s/a.md", true]);
    expect(viewer.loader.preview?.temp).toBe(true);
    expect(viewer.loader.preview?.url).toContain("&root=temp");
    expect(list).not.toHaveBeenCalled();
    expect(viewer.gone).toBe(false);
    // A home file is read as before.
    viewer.show("h1", { file: "proj/a.md" });
    await vi.waitFor(() => expect(read.mock.calls.at(-1)).toEqual(["h1", "proj/a.md", false]));
  });
});
