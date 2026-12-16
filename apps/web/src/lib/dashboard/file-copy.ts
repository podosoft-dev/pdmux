/**
 * What "copy all" puts on the clipboard for a file preview — one rule for the files dock and for
 * the viewer a terminal link opens.
 *
 * ⚠ THE TEXT COMES FROM THE FILE, NOT FROM THE SCREEN. Line numbers, the rendered Markdown and the
 * code view's own markup are not in it, so the same text is copied whichever way the file is being
 * looked at. When the lines the preview holds ARE the whole file (`isWholeFile`), they are copied
 * without a request. In every other case (the preview was cut by lines, by line length or by size,
 * or the file has `\r\n` ends the preview drops) the raw file is fetched and that is copied.
 *
 * ⚠ SAFARI TAKES A CLIPBOARD WRITE ONLY INSIDE THE TAP. So the fetch cannot come first: the write is
 * handed a `ClipboardItem` whose text is a promise, in the tap itself, and the promise does the
 * fetch. Where that is missing the text is fetched first and written after; if the browser then
 * refuses because the tap is too old, the text is kept ready and one more tap puts it out.
 *
 * ⚠ NEVER A PART. The raw file counts only if it arrived whole: an error status, a redirect, a body
 * shorter than the response said, or a connection that broke all reject, and the clipboard is left
 * as it was.
 *
 * ⚠ WHAT THE AGENT KEEPS OF THE FILE. It hands the file over as lines: carriage returns and the final
 * newline are already gone, and a line past its length cap is cut. So the lines are joined with `\n`
 * and the final newline is put back only when the size on disk proves it was there. A file with
 * `\r\n` ends never passes `isWholeFile` (its size is larger than its lines), so it is fetched raw and
 * keeps them.
 */
import { writeClipboard } from "@pdmux/ui";
import type { FilePreviewKind } from "@pdmux/core";
import type { FsFileView } from "./types";

/** The kinds whose preview is the file's own text. Markdown counts, rendered or not. */
const TEXT_KINDS: ReadonlySet<FilePreviewKind | null> = new Set(["text", "markdown"]);

/**
 * The file whose text may be copied, or null where there is nothing to copy: another kind of
 * preview (a picture, a PDF, sound, video), a read that is still going or failed, a binary file.
 */
export function copyableFile(
  preview: { kind: FilePreviewKind | null; path: string } | null,
  file: FsFileView | null,
  loading: boolean,
): FsFileView | null {
  if (!preview || !TEXT_KINDS.has(preview.kind) || loading || !file) return null;
  if (file.error || file.binary || file.path !== preview.path) return null;
  return file;
}

/** The text of the file as the agent read it (see the note at the top about line ends). */
export function fileText(file: FsFileView): string {
  const body = file.lines.join("\n");
  // The agent drops exactly one final newline, and `bytes` is the size on disk: one byte more than
  // the lines account for is that newline. A cut file says nothing about its end, so none is added.
  const finalNewline = !file.truncated && new TextEncoder().encode(body).length + 1 === file.bytes;
  return finalNewline ? `${body}\n` : body;
}

/**
 * The largest file "copy all" fetches. Measured on 2026-12-16 on loopback, fetch to clipboard
 * written: 20 MB took 0.2 s in Chromium and 0.3-0.45 s in WebKit, 50 MB 0.5 s and 1.4 s. The cap is
 * lower than what the desktop engines manage because a phone holds the text three times while it is
 * put together (bytes, string, blob) and the link adds its own time.
 */
export const COPY_MAX_BYTES = 20 * 1024 * 1024;

/** `true` when the lines the preview holds are the whole file, so nothing needs fetching. */
export function isWholeFile(file: FsFileView): boolean {
  if (file.truncated) return false;
  const length = new TextEncoder().encode(file.lines.join("\n")).length;
  // The agent drops exactly one final newline; with or without it the size on disk must match.
  return length === file.bytes || length + 1 === file.bytes;
}

/** `true` when the text reached the clipboard. Never throws. */
export async function copyFileText(file: FsFileView, write: (text: string) => Promise<boolean> = writeClipboard): Promise<boolean> {
  try {
    return await write(fileText(file));
  } catch {
    return false;
  }
}

export type CopyOutcome =
  | { status: "copied" }
  /** The browser refused a text the person already has: the usual "could not copy". */
  | { status: "refused" }
  | { status: "too-large"; bytes: number }
  /** The whole file is here but the browser would not take it now; one more tap writes `text`. */
  | { status: "ready"; text: string }
  /** The raw file could not be read whole; nothing was copied. */
  | { status: "fetch-failed" }
  /** Another file was opened or the panel closed first; nothing was copied and nothing is to be said. */
  | { status: "aborted" };

export interface CopyDeps {
  fetch?: typeof fetch;
  clipboard?: Pick<Clipboard, "write"> | null;
  item?: (text: Promise<Blob>) => ClipboardItem;
  write?: (text: string) => Promise<boolean>;
}

class WholeReadError extends Error {}

/** The raw file as text, or a rejection. Decoded without dropping a leading byte-order mark. */
export async function fetchWholeText(url: string, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<string> {
  const response = await fetcher(url, { signal, credentials: "same-origin" });
  if (!response.ok || response.redirected) throw new WholeReadError(`status ${response.status}`);
  // A body cut short by the connection rejects here; one the server cut short while saying how long it would be is caught below.
  const body = await response.arrayBuffer();
  const declared = response.headers.get("content-length");
  // A compressed transfer is decoded before this point, so its declared length is not this one.
  if (declared !== null && !response.headers.get("content-encoding") && Number(declared) !== body.byteLength) {
    throw new WholeReadError("short body");
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(body);
}

function browserItem(text: Promise<Blob>): ClipboardItem {
  return new ClipboardItem({ "text/plain": text });
}

/**
 * Copies the whole file, called IN the tap. Never throws.
 *
 * `url` is the download route for this file (`filesApi.url`, with the temporary-folder flag where
 * it applies). Nothing is awaited before the clipboard is handed its work.
 */
export function copyWholeFile(file: FsFileView, url: string, signal: AbortSignal, deps: CopyDeps = {}): Promise<CopyOutcome> {
  const write = deps.write ?? writeClipboard;
  if (isWholeFile(file)) {
    return copyFileText(file, write).then((ok): CopyOutcome => (ok ? { status: "copied" } : { status: "refused" }));
  }
  // The size is known from the listing, so the cap is checked before any request.
  if (file.bytes > COPY_MAX_BYTES) return Promise.resolve({ status: "too-large", bytes: file.bytes });
  return fetchAndCopy(url, signal, deps, write);
}

async function fetchAndCopy(url: string, signal: AbortSignal, deps: CopyDeps, write: (text: string) => Promise<boolean>): Promise<CopyOutcome> {
  let text: string | null = null;
  const fetched = fetchWholeText(url, signal, deps.fetch ?? fetch).then((value) => {
    text = value;
    return value;
  });
  // Handled here, so a rejection nobody awaits yet is not "unhandled".
  const settled = fetched.then(() => true, () => false);
  const clipboard = deps.clipboard === undefined ? (typeof navigator !== "undefined" ? navigator.clipboard : null) : deps.clipboard;
  const makeItem = deps.item ?? (typeof ClipboardItem === "undefined" ? null : browserItem);
  if (clipboard && typeof clipboard.write === "function" && makeItem) {
    try {
      await clipboard.write([makeItem(fetched.then((value) => new Blob([value], { type: "text/plain" })))]);
      return { status: "copied" };
    } catch {
      // Refused, or the fetch behind it failed: told apart below.
    }
  }
  const ok = await settled;
  if (signal.aborted) return { status: "aborted" };
  if (!ok || text === null) return { status: "fetch-failed" };
  // Here only when the browser refused the promise form or has none: try once more, the plain way.
  if (await write(text).catch(() => false)) return { status: "copied" };
  return { status: "ready", text };
}
