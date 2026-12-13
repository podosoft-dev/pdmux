import { describe, expect, it, vi } from "vitest";
import type { TerminalSlot } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { FileLinkResolver, FileViewerState, sessionRef } from "../src/lib/dashboard/file-links.svelte";
import type { HostView } from "../src/lib/dashboard/types";
import type { FsFileView } from "../src/lib/dashboard/types";

const slot = (over: Partial<TerminalSlot> = {}): TerminalSlot => ({ id: "s1", hostId: "h1", kind: "attach", session: "main", ...over });
const own = slot({ backend: "tmux", tmuxId: "$7" });
const host = (over: Partial<HostView> = {}): HostView => ({ id: "h1", capabilities: ["files"], agentVersion: "0.1.45", ...over }) as HostView;

describe("[TC-NEW-F2-4] the web asks a host about printed paths once per question", () => {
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
    await resolver.resolve(own, ["a.ts"]);
    await resolver.resolve(own, ["a.ts"]);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("leaves a busy host alone for at least its Retry-After, and every host on the user budget", async () => {
    let now = 0;
    let code = "HOST_FILES_BUSY";
    const resolve = vi.fn(async () => {
      throw new ApiError(code, "busy", 429, undefined, 60);
    });
    const resolver = new FileLinkResolver(() => host(), { resolve }, () => now);
    await resolver.resolve(own, ["a.ts"]);
    now = 59_000;
    await resolver.resolve(own, ["a.ts"]);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(await resolver.resolve({ ...own, hostId: "h2" }, ["a.ts"])).toEqual([null]);
    expect(resolve).toHaveBeenCalledTimes(2);
    now = 61_000;
    code = "RATE_LIMIT_EXCEEDED";
    await resolver.resolve(own, ["a.ts"]);
    expect(resolve).toHaveBeenCalledTimes(3);
    await resolver.resolve({ ...own, hostId: "h2" }, ["a.ts"]);
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it("asks nothing for a host without the files capability or a pane without a session", async () => {
    const resolve = vi.fn();
    expect(await new FileLinkResolver(() => host({ capabilities: [] }), { resolve }).resolve(own, ["a.ts"])).toEqual([null]);
    expect(await new FileLinkResolver(() => host(), { resolve }).resolve(slot(), ["a.ts"])).toEqual([null]);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe("[TC-NEW-F2-5] the viewer tells a file that went away from one it could not read", () => {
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
