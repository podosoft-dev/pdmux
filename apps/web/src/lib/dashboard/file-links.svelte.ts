/**
 * File links in terminals, the app's half: asking a host which printed paths are files, and the
 * one viewer a click opens.
 *
 * `@pdmux/ui` finds the candidates, draws the links and owns the click; it cannot talk to a server
 * or open a dialog (`[TC-PDUI-030]`). So each pane is given `resolveFiles` and `onOpenFile` from
 * here, and both lead to the same `FileViewerState`, mounted once per shell.
 */
import { getContext, setContext } from "svelte";
import type { TerminalSlot } from "@pdmux/core";
import type { FileLinkAnswer, FileLinkTarget } from "@pdmux/ui";
import { ApiError } from "@podosoft/podokit-api-client";
import { NoteFileLinks } from "#lib/notes/note-file-links.svelte.js";
import { errorCode, filesApi } from "./api";
import { FilePreviewLoader } from "./file-preview-loader.svelte";
import type { HostView } from "./types";

/**
 * The session a pane's question is about: its engine id, `sessionId` (native) or `tmuxId` (`$N`).
 *
 * ⚠ NEVER THE NAME. The route refuses a name (400 `FILE_RESOLVE_INVALID`): a name can be reused
 * by another session after a rename, and the answer is about one session's directory. A pane
 * whose session has neither id yet (a bare shell, an older agent's tmux session) has no links.
 */
export function sessionRef(slot: TerminalSlot): string | null {
  return slot.sessionId ?? slot.tmuxId ?? null;
}

/** How long a host that said "too many" is left alone when it does not say for how long. */
export const FILE_LINK_BUSY_MS = 30_000;

/**
 * Why a question about printed paths got no answer this time: the host or the budget is busy, or the
 * request failed. Not a "no": the link layer leaves those paths unanswered and asks again later.
 */
export class FileLinkUnanswered extends Error {
  constructor(readonly code: string) {
    super(`The host did not answer about these paths (${code})`);
    this.name = "FileLinkUnanswered";
  }
}

/**
 * Asks a host which printed paths are files.
 *
 * ⚠ A HOST THAT CANNOT ANSWER IS NOT ASKED AGAIN UNTIL ITS AGENT CHANGES. An agent older than the
 * route (409 `HOST_FILES_UNSUPPORTED`) would refuse every hover in every pane; the refusal is
 * remembered with the agent version it came from, so updating the agent is what turns links on.
 *
 * ⚠ ONLY A REAL ANSWER IS AN ANSWER. A busy host, the user's request budget, a host that did not
 * answer in time and a failed request REJECT with `FileLinkUnanswered`; they are never turned into
 * "no file", because the link layer remembers a "no" and would then decide what a word opens from
 * an answer nobody gave. "No file" without asking is only for what cannot change by asking again:
 * a pane without a session, a host without the files capability, an agent that refused.
 */
export class FileLinkResolver {
  readonly #hostOf: (hostId: string) => HostView | null | undefined;
  readonly #api: Pick<typeof filesApi, "resolve">;
  readonly #unsupported = new Map<string, string | null>();
  /** Hosts (or, for the per-user budget, every host: key "*") not to ask until this time. */
  readonly #quietUntil = new Map<string, number>();
  readonly #now: () => number;

  constructor(hostOf: (hostId: string) => HostView | null | undefined, api: Pick<typeof filesApi, "resolve"> = filesApi, now: () => number = Date.now) {
    this.#hostOf = hostOf;
    this.#api = api;
    this.#now = now;
  }

  /** Whether a pane on this host can have links at all (not whether it may ask right now). */
  supports(hostId: string): boolean {
    const host = this.#hostOf(hostId);
    if (host && !host.capabilities.includes("files")) return false;
    if (!this.#unsupported.has(hostId)) return true;
    const refused = this.#unsupported.get(hostId) ?? null;
    if ((host?.agentVersion ?? null) !== refused) {
      this.#unsupported.delete(hostId);
      return true;
    }
    return false;
  }

  /** Whether this host, or every host, was told to wait. */
  #quiet(hostId: string): boolean {
    const now = this.#now();
    return (this.#quietUntil.get(hostId) ?? 0) > now || (this.#quietUntil.get("*") ?? 0) > now;
  }

  resolve = async (slot: TerminalSlot, paths: string[]): Promise<(FileLinkAnswer | null)[]> => {
    const none = paths.map(() => null);
    const session = sessionRef(slot);
    if (!session || paths.length === 0 || !this.supports(slot.hostId)) return none;
    if (this.#quiet(slot.hostId)) throw new FileLinkUnanswered("HOST_FILES_BUSY");
    let answer: Awaited<ReturnType<typeof filesApi.resolve>>;
    try {
      answer = await this.#api.resolve(slot.hostId, session, paths);
    } catch (cause) {
      const code = errorCode(cause);
      if (code === "HOST_FILES_UNSUPPORTED") {
        this.#unsupported.set(slot.hostId, this.#hostOf(slot.hostId)?.agentVersion ?? null);
        return none;
      }
      if (code === "HOST_FILES_BUSY" || code === "RATE_LIMIT_EXCEEDED") {
        // ⚠ NOT ONCE PER HOVER. A 429 is a budget; asking again on the next line spends it. The
        // per-user budget covers every host, so that one quiets them all.
        const seconds = cause instanceof ApiError ? cause.retryAfterSeconds : undefined;
        const wait = Math.max(FILE_LINK_BUSY_MS, (seconds ?? 0) * 1000);
        this.#quietUntil.set(code === "RATE_LIMIT_EXCEEDED" ? "*" : slot.hostId, this.#now() + wait);
      }
      throw new FileLinkUnanswered(code);
    }
    return paths.map((path, index) => {
      const entry = answer.entries[index];
      if (!entry || entry.path !== path) return null;
      // A home file wins; `temp` is the answer only when there is no home file, and only an
      // absolute path (a server that sent anything else is not believed).
      if (entry.file) return entry.file;
      return typeof entry.temp === "string" && entry.temp.startsWith("/") ? { temp: entry.temp } : null;
    });
  };
}

/**
 * The one file viewer of a shell. Opening another link while it is open replaces what it shows;
 * it never stacks.
 */
export class FileViewerState {
  open = $state(false);
  hostId = $state<string | null>(null);
  target = $state<FileLinkTarget | null>(null);
  /** The file was read and is not there any more: it moved or was deleted after the link appeared. */
  gone = $state(false);
  readonly loader: FilePreviewLoader;
  readonly #api: Pick<typeof filesApi, "list">;
  /** What had the keyboard when the viewer opened — the terminal — so closing gives it back. */
  #returnTo: HTMLElement | null = null;
  #ticket = 0;

  constructor(api: Pick<typeof filesApi, "list" | "read" | "url"> = filesApi) {
    this.#api = api;
    this.loader = new FilePreviewLoader(api);
  }

  show = (hostId: string, target: FileLinkTarget): void => {
    if (!this.open && typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      this.#returnTo = document.activeElement;
    }
    this.hostId = hostId;
    this.target = target;
    this.open = true;
    this.#load();
  };

  retry = (): void => {
    if (this.hostId && this.target) this.#load();
  };

  /** Called when the dialog closes, however it closes. */
  closed = (): void => {
    this.open = false;
    this.#ticket += 1;
    this.loader.close();
  };

  /** Close to go somewhere else ("Open in Files"): the keyboard stays where that place puts it. */
  leave = (): void => {
    this.#returnTo = null;
    this.closed();
  };

  /** After the dialog has gone: the keyboard goes back to what had it, the terminal. */
  restoreFocus = (): void => {
    const back = this.#returnTo;
    this.#returnTo = null;
    if (back?.isConnected) back.focus({ preventScroll: true });
  };

  #load(): void {
    const hostId = this.hostId;
    const target = this.target;
    if (!hostId || !target) return;
    const ticket = ++this.#ticket;
    this.gone = false;
    const temp = target.temp === true;
    void this.loader.open(hostId, target.file, temp).then(() => this.#checkGone(ticket, hostId, target.file, temp));
  }

  /**
   * Tell "it is gone" apart from "it could not be read".
   *
   * ⚠ THE CONTENT ROUTE HAS NO CODE FOR "MISSING". Measured against the dev stack (2026-12-13,
   * agent 0.1.45): a missing file, a directory and an unreadable file all answer 200 with
   * `lines: []` and an `error` that is the host's own sentence (`openat …: no such file or
   * directory`, `is a directory`, `openat …: permission denied`), and a missing folder lists the
   * same way. The sentence is not a contract, so this never reads it. It asks the listing instead:
   * the nearest folder that lists, and whether the next name on the way is in it.
   */
  async #checkGone(ticket: number, hostId: string, file: string, temp: boolean): Promise<void> {
    // ⚠ NOT FOR A TEMP FILE: the listing is the home's and the temporary folder is never listed, so
    // there is nothing to compare with. A failed read stays "could not be read" with a retry.
    if (temp || ticket !== this.#ticket || !this.loader.file?.error) return;
    const gone = await missingOnHost(this.#api, hostId, file);
    if (ticket === this.#ticket && gone) this.gone = true;
  }
}

/** How many folders up `missingOnHost` looks for one that lists (a file several folders deep that went with its folders). */
const GONE_DEPTH = 8;

/**
 * Whether `file` (home-relative) is not on the host: the nearest ancestor that lists does not hold
 * the next name on the way. `false` when that cannot be told — a listing that failed at the home
 * itself, a request that failed, or a listing cut short (the name may be past the cut).
 */
export async function missingOnHost(api: Pick<typeof filesApi, "list">, hostId: string, file: string): Promise<boolean> {
  const parts = file.split("/").filter(Boolean);
  for (let depth = 1; depth <= Math.min(GONE_DEPTH, parts.length); depth += 1) {
    const dir = parts.slice(0, parts.length - depth).join("/");
    const name = parts[parts.length - depth];
    let listing: Awaited<ReturnType<typeof filesApi.list>>;
    try {
      listing = await api.list(hostId, dir);
    } catch {
      return false;
    }
    if (listing.error) continue;
    if (listing.truncated || listing.dropped > 0) return false;
    return !listing.entries.some((entry) => entry.name === name);
  }
  return false;
}

const FILE_LINKS_KEY = Symbol("pdmux-file-links");

/** What a shell gives its panes: who answers the question, and where the answer opens. */
export interface FileLinks {
  viewer: FileViewerState;
  resolver: FileLinkResolver;
  /** The same answers for the paths written in notes. */
  notes: NoteFileLinks;
  /** `TerminalGrid`'s `resolveFiles`. */
  resolveFiles: (slot: TerminalSlot, paths: string[]) => Promise<(FileLinkAnswer | null)[]>;
  /** `TerminalGrid`'s `onOpenFile`. */
  openFile: (slot: TerminalSlot, target: FileLinkTarget) => void;
}

export function createFileLinks(hostOf: (hostId: string) => HostView | null | undefined): FileLinks {
  const viewer = new FileViewerState();
  const resolver = new FileLinkResolver(hostOf);
  return {
    viewer,
    resolver,
    notes: new NoteFileLinks(resolver, hostOf),
    resolveFiles: resolver.resolve,
    openFile: (slot, target) => viewer.show(slot.hostId, target),
  };
}

/** One per shell: the product shell and the detached terminal window each call this once. */
export function provideFileLinks(hostOf: (hostId: string) => HostView | null | undefined): FileLinks {
  const links = createFileLinks(hostOf);
  setContext(FILE_LINKS_KEY, links);
  return links;
}

/** The shell's file links, or `null` outside a shell (a pane drawn there has none). */
export function useFileLinks(): FileLinks | null {
  return getContext<FileLinks | undefined>(FILE_LINKS_KEY) ?? null;
}
