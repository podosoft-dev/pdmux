/**
 * Loading one file for the preview — the explorer's and the terminal's file viewer's.
 *
 * ⚠ ONE PLACE, TWO SCREENS. The files dock and the viewer a terminal link opens show the same
 * preview (`file-preview.svelte`), so they read it the same way: a text or Markdown file through
 * the content route, anything else as a URL the browser fetches itself. A second copy of this
 * would drift the first time one of them learned a new kind.
 */
import { previewableAs, type FilePreviewKind } from "@pdmux/core";
import type { FsFileView } from "./types";
import { filesApi } from "./api";

/** `temp`: `path` is absolute, under the host's temporary folder, and every read of it says so. */
export interface FilePreview { path: string; url: string; kind: FilePreviewKind | null; temp?: true }

export class FilePreviewLoader {
  preview = $state<FilePreview | null>(null);
  file = $state<FsFileView | null>(null);
  fileLoading = $state(false);
  /**
   * The image being previewed — a URL the browser fetches itself.
   *
   * ⚠ NOT BYTES THROUGH THIS STORE. An `<img src>` lets the browser stream,
   * decode and cache the picture without the page ever holding it, which is the
   * difference between previewing a 12 MB photo and freezing the tab.
   */
  image = $state<{ path: string; url: string } | null>(null);

  readonly #api: Pick<typeof filesApi, "read" | "url">;
  /** Guards against a slow answer landing after the user moved on. */
  #request = 0;

  constructor(api: Pick<typeof filesApi, "read" | "url"> = filesApi) {
    this.#api = api;
  }

  /** Show a file. The promise settles when a text read has (a URL-loaded kind settles at once). */
  open(hostId: string, path: string, temp = false): Promise<void> {
    this.close();
    const kind = previewableAs(path.split("/").pop() ?? path);
    this.preview = { path, kind, url: this.#api.url(hostId, path, true, temp), ...(temp ? { temp: true as const } : {}) };
    this.image = kind === "image" ? { path, url: this.preview.url } : null;
    return kind === "text" || kind === "markdown" ? this.#read(hostId, path, temp) : Promise.resolve();
  }

  close(): void {
    this.#request += 1;
    this.preview = null;
    this.file = null;
    this.fileLoading = false;
    this.image = null;
  }

  async #read(hostId: string, path: string, temp: boolean): Promise<void> {
    const ticket = ++this.#request;
    this.fileLoading = true;
    this.file = null;
    try {
      const file = await this.#api.read(hostId, path, temp);
      if (ticket === this.#request) {
        this.file = file;
        this.fileLoading = false;
      }
    } catch (cause) {
      if (ticket !== this.#request) return;
      this.fileLoading = false;
      this.file = { path, lines: [], binary: false, truncated: false, bytes: 0, error: cause instanceof Error ? cause.message : String(cause) };
    }
  }
}
