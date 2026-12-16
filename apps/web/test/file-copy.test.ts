import { describe, expect, test, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { COPY_MAX_BYTES, copyFileText, copyWholeFile, copyableFile, fetchWholeText, fileText, isWholeFile } from "../src/lib/dashboard/file-copy";
import type { FsFileView } from "../src/lib/dashboard/types";

/** A file as the agent hands it over: one final newline and each line's carriage returns dropped. */
function read(disk: string, extra: Partial<FsFileView> = {}): FsFileView {
  return {
    path: "a.txt",
    lines: disk.replace(/\n$/, "").split("\n").map((line) => line.replace(/\r+$/, "")),
    binary: false,
    truncated: false,
    bytes: new TextEncoder().encode(disk).length,
    error: null,
    ...extra,
  };
}

describe("the text of 'copy all' [TC-PDFILE-089]", () => {
  test.each([
    ["a final newline", "alpha\nbeta\n"],
    ["no final newline", "alpha\nbeta"],
    ["blank lines at both ends and inside", "\n\nmiddle\n\n\nend\n\n"],
    ["a file of one newline", "\n"],
    ["an empty file", ""],
    ["a code point outside the basic plane and Hangul", "\u{1F600} x\n\uC548\uB155\n"],
  ])("%s comes out as it is on disk", (_name, disk) => {
    expect(fileText(read(disk))).toBe(disk);
  });

  test("a file with CRLF ends is not the whole file the preview holds, so it is fetched raw and keeps them", async () => {
    const file = read("alpha\r\nbeta\r\n");
    expect(isWholeFile(file)).toBe(false);
    const write = vi.fn().mockResolvedValue(true);
    const outcome = await copyWholeFile(file, "/raw", new AbortController().signal, {
      fetch: reply("alpha\r\nbeta\r\n"), clipboard: null, write,
    });
    expect(outcome).toEqual({ status: "copied" });
    expect(write).toHaveBeenCalledWith("alpha\r\nbeta\r\n");
  });

  test("a file read only in part gets no invented final newline", () => {
    expect(fileText(read("one\ntwo\n", { truncated: true, bytes: 9_000_000 }))).toBe("one\ntwo");
  });
});

describe("which previews can be copied [TC-PDFILE-094] [TC-PDFILE-095]", () => {
  const preview = { kind: "text" as const, path: "a.txt" };
  const file = read("x\n");

  test("a text or Markdown file that was read", () => {
    expect(copyableFile(preview, file, false)).toBe(file);
    expect(copyableFile({ kind: "markdown", path: "a.txt" }, file, false)).toBe(file);
  });

  test.each(["image", "pdf", "audio", "video", null] as const)("not a %s preview", (kind) => {
    expect(copyableFile({ kind, path: "a.txt" }, file, false)).toBeNull();
  });

  test("not while the read is going, after it failed, for a binary file, or for another file's text", () => {
    expect(copyableFile(preview, null, true)).toBeNull();
    expect(copyableFile(preview, file, true)).toBeNull();
    expect(copyableFile(preview, { ...file, error: "permission denied" }, false)).toBeNull();
    expect(copyableFile(preview, { ...file, binary: true }, false)).toBeNull();
    expect(copyableFile(preview, { ...file, path: "other.txt" }, false)).toBeNull();
    expect(copyableFile(null, file, false)).toBeNull();
  });
});

describe("handing the text over [TC-PDFILE-092] [TC-PDFILE-093]", () => {
  test("the write is called in the same turn, before anything is awaited (Safari wants it inside the tap)", () => {
    const write = vi.fn().mockResolvedValue(true);
    void copyFileText(read("x\n"), write);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("x\n");
  });

  test("true when the browser took it, false when it refused or threw", async () => {
    expect(await copyFileText(read("x"), async () => true)).toBe(true);
    expect(await copyFileText(read("x"), async () => false)).toBe(false);
    expect(await copyFileText(read("x"), async () => { throw new Error("denied"); })).toBe(false);
  });
});

describe("the button is named in both languages [TC-PDWEB-462]", () => {
  test("every word has an English and a Korean text, and they differ", () => {
    for (const key of ["copyAll", "copied", "copying", "copyFailed", "copyTooLarge", "copyReady", "copyFetchFailed"] as const) {
      expect(en.dash.files[key], key).toBeTruthy();
      expect(ko.dash.files[key], key).toBeTruthy();
      expect(ko.dash.files[key], key).not.toBe(en.dash.files[key]);
    }
  });
});

/** What the download route answers: the file's bytes with their length, or an error status. */
function reply(body: string, init: { status?: number; headers?: Record<string, string> } = {}): typeof fetch {
  const bytes = new TextEncoder().encode(body);
  return vi.fn(async () => new Response(bytes, { status: init.status ?? 200, headers: { "content-length": String(bytes.length), ...init.headers } })) as unknown as typeof fetch;
}
const cut = (disk: string, extra: Partial<FsFileView> = {}): FsFileView => read(disk, { truncated: true, lines: disk.split("\n").slice(0, 2), ...extra });
const signal = (): AbortSignal => new AbortController().signal;

describe("what counts as the whole file [TC-PDFILE-096]", () => {
  test("lines that add up to the size on disk, with or without the last newline", () => {
    expect(isWholeFile(read("a\nb\n"))).toBe(true);
    expect(isWholeFile(read("a\nb"))).toBe(true);
    expect(isWholeFile(read(""))).toBe(true);
  });

  test("not when it was cut by lines, by line length or by size, or when the sizes differ", () => {
    expect(isWholeFile(cut("a\nb\nc\n"))).toBe(false);
    // A cut by line length leaves `truncated` set and the bytes of the real file.
    expect(isWholeFile(read("x".repeat(600), { lines: ["x".repeat(500)], truncated: true }))).toBe(false);
    // `truncated` unset but the size says there is more: believed.
    expect(isWholeFile(read("a\nb\n", { bytes: 99 }))).toBe(false);
  });

  test("a whole file is copied without a request; a cut one fetches the raw file and copies that", async () => {
    const whole = vi.fn() as unknown as typeof fetch;
    expect(await copyWholeFile(read("a\nb\n"), "/raw", signal(), { fetch: whole, write: async () => true })).toEqual({ status: "copied" });
    expect(whole).not.toHaveBeenCalled();
    const write = vi.fn().mockResolvedValue(true);
    const fetcher = reply("a\nb\nc\n");
    expect(await copyWholeFile(cut("a\nb\nc\n"), "/raw?p", signal(), { fetch: fetcher, clipboard: null, write })).toEqual({ status: "copied" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith("a\nb\nc\n");
  });
});

describe("never a part [TC-PDFILE-099]", () => {
  const file = cut("a\nb\nc\n");
  const failures: [string, typeof fetch][] = [
    ["an error status", reply('{"error":{"code":"FILE_READ_FAILED"}}', { status: 502 })],
    ["a body shorter than the response said", vi.fn(async () => new Response("a\nb", { headers: { "content-length": "6" } })) as unknown as typeof fetch],
    ["a connection that broke", vi.fn(async () => { throw new TypeError("network error"); }) as unknown as typeof fetch],
    ["a body that broke half way", vi.fn(async () => new Response(new ReadableStream({ pull(c) { c.error(new TypeError("reset")); } }))) as unknown as typeof fetch],
  ];
  test.each(failures)("%s: nothing is written, and the outcome says so", async (_name, fetcher) => {
    const write = vi.fn().mockResolvedValue(true);
    expect(await copyWholeFile(file, "/raw", signal(), { fetch: fetcher, clipboard: null, write })).toEqual({ status: "fetch-failed" });
    expect(write).not.toHaveBeenCalled();
  });

  test("with the promise form, the clipboard's own promise rejects and nothing is written", async () => {
    const clipboard = { write: vi.fn(async (items: ClipboardItem[]) => { await (items[0] as unknown as { text: Promise<Blob> }).text; }) };
    const outcome = await copyWholeFile(file, "/raw", signal(), {
      fetch: reply("x", { status: 502 }), clipboard, item: (text) => ({ text }) as unknown as ClipboardItem, write: vi.fn(),
    });
    expect(outcome).toEqual({ status: "fetch-failed" });
    expect(clipboard.write).toHaveBeenCalledTimes(1);
  });

  test("a redirect (a sign-in page) is not the file", async () => {
    const redirected = vi.fn(async () => Object.defineProperty(new Response("<html>"), "redirected", { value: true })) as unknown as typeof fetch;
    await expect(fetchWholeText("/raw", signal(), redirected)).rejects.toThrow();
  });

  test("a leading byte-order mark and a compressed transfer are kept apart from the length check", async () => {
    expect(await fetchWholeText("/raw", signal(), reply("\uFEFFhi"))).toBe("\uFEFFhi");
    const gzipped = vi.fn(async () => new Response("hello", { headers: { "content-length": "3", "content-encoding": "gzip" } })) as unknown as typeof fetch;
    expect(await fetchWholeText("/raw", signal(), gzipped)).toBe("hello");
  });
});

describe("the size cap [TC-PDFILE-100]", () => {
  test("a file past the cap makes no request and says its size", async () => {
    const fetcher = vi.fn() as unknown as typeof fetch;
    const big = cut("a\nb\nc\n", { bytes: COPY_MAX_BYTES + 1 });
    expect(await copyWholeFile(big, "/raw", signal(), { fetch: fetcher })).toEqual({ status: "too-large", bytes: COPY_MAX_BYTES + 1 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  test("a file exactly at the cap is fetched", async () => {
    const fetcher = reply("a\nb\nc\n");
    const atCap = cut("a\nb\nc\n", { bytes: COPY_MAX_BYTES });
    expect(await copyWholeFile(atCap, "/raw", signal(), { fetch: fetcher, clipboard: null, write: async () => true })).toEqual({ status: "copied" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("dropping a copy that nobody waits for [TC-PDFILE-098]", () => {
  test("an abort while the file comes ends as aborted and nothing is written", async () => {
    const controller = new AbortController();
    const fetcher = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })) as unknown as typeof fetch;
    const write = vi.fn().mockResolvedValue(true);
    const pending = copyWholeFile(cut("a\nb\nc\n"), "/raw", controller.signal, { fetch: fetcher, clipboard: null, write });
    controller.abort();
    expect(await pending).toEqual({ status: "aborted" });
    expect(write).not.toHaveBeenCalled();
  });
});

describe("Safari takes the write only inside the tap [TC-PDFILE-101]", () => {
  test("the clipboard is handed a promise of the text in the same turn as the call, before the fetch finishes", async () => {
    let release: (value: Response) => void = () => undefined;
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })) as unknown as typeof fetch;
    const blobs: Promise<Blob>[] = [];
    const clipboard = { write: vi.fn(async () => { await blobs[0]; }) };
    const pending = copyWholeFile(cut("a\nb\nc\n"), "/raw", signal(), {
      fetch: fetcher, clipboard, item: (text) => { blobs.push(text); return {} as ClipboardItem; }, write: vi.fn(),
    });
    // Synchronously, with nothing awaited yet: the fetch is on its way and the clipboard has its work.
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(clipboard.write).toHaveBeenCalledTimes(1);
    release(new Response("a\nb\nc\n", { headers: { "content-length": "6" } }));
    expect(await pending).toEqual({ status: "copied" });
    expect(await (await blobs[0]!).text()).toBe("a\nb\nc\n");
  });
});

describe("a browser that cannot take it now [TC-PDFILE-102]", () => {
  test("refused after the file arrived: the text is kept ready, not lost and not claimed copied", async () => {
    const clipboard = { write: vi.fn().mockRejectedValue(new DOMException("old tap", "NotAllowedError")) };
    const outcome = await copyWholeFile(cut("a\nb\nc\n"), "/raw", signal(), {
      fetch: reply("a\nb\nc\n"), clipboard, item: () => ({}) as ClipboardItem, write: async () => false,
    });
    expect(outcome).toEqual({ status: "ready", text: "a\nb\nc\n" });
  });

  test("without the promise form the plain write is tried once the file is here", async () => {
    const write = vi.fn().mockResolvedValue(true);
    const outcome = await copyWholeFile(cut("a\nb\nc\n"), "/raw", signal(), { fetch: reply("a\nb\nc\n"), clipboard: null, write });
    expect(outcome).toEqual({ status: "copied" });
    expect(write).toHaveBeenCalledWith("a\nb\nc\n");
  });
});

test("the toast that said only a part was copied is gone from both catalogues [TC-PDFILE-096]", () => {
  expect(Object.keys(en.dash.files)).not.toContain("copiedPart");
  expect(Object.keys(ko.dash.files)).not.toContain("copiedPart");
});
