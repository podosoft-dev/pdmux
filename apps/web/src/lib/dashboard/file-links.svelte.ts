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
import type { FileLinkTarget } from "@pdmux/ui";
import { ApiError } from "@podosoft/podokit-api-client";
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
 * Asks a host which printed paths are files.
 *
 * ⚠ A HOST THAT CANNOT ANSWER IS NOT ASKED AGAIN UNTIL ITS AGENT CHANGES. An agent older than the
 * route (409 `HOST_FILES_UNSUPPORTED`) would refuse every hover in every pane; the refusal is
 * remembered with the agent version it came from, so updating the agent is what turns links on.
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

  /** Whether a pane on this host should try at all. */
  supports(hostId: string): boolean {
    const host = this.#hostOf(hostId);
    if (host && !host.capabilities.includes("files")) return false;
    const now = this.#now();
    if ((this.#quietUntil.get(hostId) ?? 0) > now || (this.#quietUntil.get("*") ?? 0) > now) return false;
    if (!this.#unsupported.has(hostId)) return true;
    const refused = this.#unsupported.get(hostId) ?? null;
    if ((host?.agentVersion ?? null) !== refused) {
      this.#unsupported.delete(hostId);
      return true;
    }
    return false;
  }

  resolve = async (slot: TerminalSlot, paths: string[]): Promise<(string | null)[]> => {
    const none = paths.map(() => null);
    const session = sessionRef(slot);
    if (!session || paths.length === 0 || !this.supports(slot.hostId)) return none;
    try {
      const answer = await this.#api.resolve(slot.hostId, session, paths);
      return paths.map((path, index) => {
        const entry = answer.entries[index];
        return entry && entry.path === path ? entry.file : null;
      });
    } catch (cause) {
      const code = errorCode(cause);
      if (code === "HOST_FILES_UNSUPPORTED") {
        this.#unsupported.set(slot.hostId, this.#hostOf(slot.hostId)?.agentVersion ?? null);
      } else if (code === "HOST_FILES_BUSY" || code === "RATE_LIMIT_EXCEEDED") {
        // ⚠ NOT ONCE PER HOVER. A 429 is a budget; asking again on the next line spends it. The
        // per-user budget covers every host, so that one quiets them all.
        const seconds = cause instanceof ApiError ? cause.retryAfterSeconds : undefined;
        const wait = Math.max(FILE_LINK_BUSY_MS, (seconds ?? 0) * 1000);
        this.#quietUntil.set(code === "RATE_LIMIT_EXCEEDED" ? "*" : slot.hostId, this.#now() + wait);
      }
      return none;
    }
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
    void this.loader.open(hostId, target.file).then(() => this.#checkGone(ticket, hostId, target.file));
  }

  /**
   * Tell "it is gone" apart from "it could not be read".
   *
   * The content route answers a missing file with an error sentence like any other failure, so
   * when the read fails the parent directory is listed: a listing without the name is a file
   * that went away after the link was drawn.
   */
  async #checkGone(ticket: number, hostId: string, file: string): Promise<void> {
    if (ticket !== this.#ticket || !this.loader.file?.error) return;
    const parts = file.split("/");
    const name = parts.pop() ?? "";
    try {
      const dir = await this.#api.list(hostId, parts.join("/"));
      if (ticket !== this.#ticket) return;
      if (!dir.error && !dir.entries.some((entry) => entry.name === name)) this.gone = true;
    } catch {
      // The listing failing too says nothing about the file; "could not read" stands.
    }
  }
}

const FILE_LINKS_KEY = Symbol("pdmux-file-links");

/** What a shell gives its panes: who answers the question, and where the answer opens. */
export interface FileLinks {
  viewer: FileViewerState;
  resolver: FileLinkResolver;
  /** `TerminalGrid`'s `resolveFiles`. */
  resolveFiles: (slot: TerminalSlot, paths: string[]) => Promise<(string | null)[]>;
  /** `TerminalGrid`'s `onOpenFile`. */
  openFile: (slot: TerminalSlot, target: FileLinkTarget) => void;
}

export function createFileLinks(hostOf: (hostId: string) => HostView | null | undefined): FileLinks {
  const viewer = new FileViewerState();
  const resolver = new FileLinkResolver(hostOf);
  return {
    viewer,
    resolver,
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
