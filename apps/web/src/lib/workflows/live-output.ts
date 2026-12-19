/**
 * What a running command has printed, for the open step of the run page. The page asks for it; nothing of it comes with a live event.
 */
import { ApiError } from "@podosoft/podokit-api-client";

import type { Messages } from "#lib/i18n/messages.js";

/** A piece of a stream. `missing`: text before it did not arrive or is no longer kept. `unheard`: the server never had the start, as it began while the command ran. */
export interface LivePart {
  text: string;
  missing: boolean;
  unheard?: true;
}

/** `GET /workflows/runs/:runId/steps/:stepId/output`. */
export interface LiveStepView {
  state: "live" | "unsupported" | "withheld" | "ended";
  connected: boolean;
  version: string | null;
  unchanged?: true;
  stdout?: LivePart[];
  stderr?: LivePart[];
}

/** What the open step shows of it. */
export interface LiveShown {
  /** `asking`: no answer yet. `failed`: the last question got none, and the page asks again. `refused`: it does not. `withheld`: there is output, and this reader does not get it. */
  state: "asking" | "live" | "unsupported" | "withheld" | "failed" | "refused";
  connected: boolean;
  stdout: LivePart[];
  stderr: LivePart[];
}

export const LIVE_ASK_EVERY_MS = 1_000;
/** After a question without an answer: a server that is away or asks for fewer questions is not asked every second. */
export const LIVE_ASK_AGAIN_MS = 5_000;

export const NOTHING_YET: LiveShown = { state: "asking", connected: true, stdout: [], stderr: [] };

/** The page the questions are asked from: nobody looks at one that is hidden. */
export interface LivePage {
  hidden(): boolean;
  /** Calls back when the page is shown or hidden; returns how to stop that. */
  onChange(change: () => void): () => void;
}

/** A refusal that asking again does not change: the run is gone, or it is no longer this person's to read. */
const isRefusal = (error: unknown): boolean => {
  return error instanceof ApiError && (error.statusCode === 403 || error.statusCode === 404);
};

/**
 * Asks again and again until a question says that it was the last one (null) or the returned function is called. A question answers
 * how long to wait for the next one: that comes only after the answer, and none while the page is hidden.
 */
export function keepAsking(question: (stopped: () => boolean) => Promise<number | null>, page: LivePage): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let asking = false;
  let over = false;

  const later = (ms: number): void => {
    if (over || page.hidden()) return;
    timer = setTimeout(() => void once(), ms);
  };
  async function once(): Promise<void> {
    timer = null;
    asking = true;
    const wait = await question(() => over);
    asking = false;
    if (wait === null) over = true;
    else later(wait);
  }

  const stopWatching = page.onChange(() => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!asking) later(0);
  });
  later(0);
  return () => {
    over = true;
    if (timer) clearTimeout(timer);
    stopWatching();
  };
}

/** The tab the page is in. */
export const thisPage = (): LivePage => ({
  hidden: () => document.visibilityState === "hidden",
  onChange: (change) => {
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  },
});

/** Asks for a running command's output, once a second until it ended. */
export function followOutput(ask: (since: string | null) => Promise<LiveStepView>, show: (shown: LiveShown) => void, page: LivePage): () => void {
  let shown = NOTHING_YET;
  let version: string | null = null;
  const put = (next: LiveShown): void => {
    shown = next;
    show(next);
  };
  return keepAsking(async (stopped) => {
    try {
      const view = await ask(version);
      // What is shown stays until the run is read again and the stored result takes its place.
      if (stopped() || view.state === "ended") return null;
      if (view.state === "unsupported" || view.state === "withheld") {
        put({ state: view.state, connected: view.connected, stdout: [], stderr: [] });
        return null;
      }
      const same = view.unchanged === true;
      version = view.version;
      put({ state: "live", connected: view.connected, stdout: same ? shown.stdout : (view.stdout ?? []), stderr: same ? shown.stderr : (view.stderr ?? []) });
      return LIVE_ASK_EVERY_MS;
    } catch (error) {
      if (stopped()) return null;
      const refused = isRefusal(error);
      put(refused ? { ...NOTHING_YET, state: "refused" } : { ...shown, state: "failed" });
      return refused ? null : LIVE_ASK_AGAIN_MS;
    }
  }, page);
}

export interface StreamText {
  key: "stderr" | "stdout";
  text: string;
  /** Only the end of it is here. */
  cut: boolean;
}

/** The streams that printed something, as text, in the order the stored result has: what is missing in between is said in a line. */
export function liveStreams(shown: Pick<LiveShown, "stdout" | "stderr">, gap: string): StreamText[] {
  return (["stderr", "stdout"] as const).flatMap((key) => {
    const parts = shown[key];
    if (parts.every((part) => part.text === "")) return [];
    let text = "";
    parts.forEach((part, index) => {
      if (index > 0 && part.missing) text += `${text.endsWith("\n") ? "" : "\n"}${gap}\n`;
      text += part.text;
    });
    return [{ key, text, cut: parts[0]?.missing === true }];
  });
}

/** What there is to say beside the output; null when the text speaks for itself. */
export function liveSentence(shown: LiveShown, copy: Messages["workflows"]["runView"]["live"]): string | null {
  if (shown.state === "unsupported") return copy.unsupported;
  if (shown.state === "withheld") return copy.withheld;
  if (shown.state === "failed") return copy.failed;
  if (shown.state === "refused") return copy.refused;
  if (shown.state === "asking") return null;
  if (!shown.connected) return copy.offline;
  return liveStreams(shown, "").length === 0 ? copy.nothingYet : null;
}

/**
 * The text a box shows when a new one comes. ⚠ SOMEBODY WHO SCROLLED UP IS READING: text that only grew is added below them and
 * moves nothing, but one that lost its start, or that the stored result replaces, would slide under their eyes. They keep what
 * they read, and get the new text when they are back at the end.
 */
export function shownText(held: string, next: string, atEnd: boolean): string {
  return atEnd || next.startsWith(held) ? next : held;
}
