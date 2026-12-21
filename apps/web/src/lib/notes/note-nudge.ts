import { backgroundLeft, type BackgroundCount, type SessionActivity } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import type { HostView, SessionAutomation } from "#lib/dashboard/types.js";
import type { Messages } from "#lib/i18n/messages.js";
import { mayOperate, sharingOf } from "#lib/team-shares/list-origin.js";
import type { NoteSessionRef } from "./types";

type Copy = Messages["notes"]["nudge"];

/** What the panel reads of the session's host. */
export type NudgeHost = Pick<HostView, "id" | "connected" | "enabled" | "sharing" | "sessions">;

/** Why the session cannot be asked now. `null` when it can. */
export type NudgeHold = keyof Copy["hold"];

/**
 * Whether the session can be asked to read its notes, by its host's last report. The server and the host's agent judge
 * it again (`apps/api/src/notes/note-nudge.ts`), so this only says what is plainly so.
 *
 * ⚠ ONLY AN IDLE CLI. A state this page does not know is said as that, never offered: the sentence would be typed
 * into whatever runs there.
 */
export function nudgeHold(host: NudgeHost | undefined, ref: NoteSessionRef): NudgeHold | null {
  if (!host?.enabled || !host.connected) return "offline";
  const session = host.sessions.find((one) => (ref.backend === "native" ? one.sessionId === ref.sessionId : one.tmuxId === ref.tmuxId));
  const automation: SessionAutomation | undefined = session?.automation;
  if (automation?.lease) return "leased";
  const activity = session?.activity as (SessionActivity & { background?: BackgroundCount }) | undefined;
  switch (activity?.state) {
    case "idle":
      return backgroundLeft(activity, "agents") > 0 ? "subagents" : null;
    case "busy":
      return "working";
    case "waiting":
      return "asks";
    case "draft":
      return "typing";
    case "shell":
    case "program":
      return "noCli";
    default:
      return "unknown";
  }
}

/** Whether this person may have it asked: whoever may type there. A team share at view may not. */
export function mayNudge(host: NudgeHost | undefined): boolean {
  return host !== undefined && mayOperate(sharingOf(host));
}

/** `POST /notes/nudge` and `GET /terminal/dispatches/:id`, as far as the panel reads them. */
export interface NudgeDispatch {
  id: string;
  status: string;
  code: string | null;
  /** When the server handed it to the agent; null for one it refused itself. */
  sentAt: string | null;
}

/**
 * What came of it. `unsure` is its own answer: nobody can say whether the sentence arrived, so neither "it reads them"
 * nor "nothing was sent" is true.
 */
export interface NudgeOutcome {
  kind: "reading" | "refused" | "unsure";
  said: keyof Copy["said"];
}

/** Nothing was typed, and why. A code that is not here still says that nothing was sent, without a reason. */
const REFUSED: Readonly<Record<string, keyof Copy["said"]>> = {
  NUDGE_NOTHING_UNREAD: "noneUnread",
  NOTES_READ: "noneUnread",
  NUDGE_NO_CLI: "noCli",
  NUDGE_SESSION_BUSY: "working",
  NUDGE_SESSION_ASKS: "asks",
  NUDGE_SESSION_DRAFT: "typing",
  NOT_READY: "changed",
  NUDGE_NOT_SENT: "notInTime",
  NOTE_SESSION_NOT_FOUND: "gone",
  SESSION_GONE: "gone",
  // The agent compares before it types: the session that has the number now is another one.
  SESSION_MAY_BE_ANOTHER: "another",
  HOST_NOT_FOUND: "gone",
  FORBIDDEN: "notAllowed",
  SHARE_LEVEL_TOO_LOW: "notAllowed",
  SESSION_LEASED: "leased",
  LEASE_INTERVENED: "leased",
  AUTOMATION_DISABLED: "serverOff",
  AUTOMATION_PAUSED: "paused",
  DISPATCH_DISABLED: "hostOff",
  HOST_DISABLED: "hostDisabled",
  HOST_OFFLINE: "offline",
  HOST_DISPATCH_UNSUPPORTED: "oldAgent",
  DISPATCH_UNSUPPORTED: "oldAgent",
  SESSION_ENGINE_UPDATE_REQUIRED: "oldSession",
  RATE_LIMIT_EXCEEDED: "tooMany",
};

const refused = (code: string | null): NudgeOutcome => ({ kind: "refused", said: (code !== null && REFUSED[code]) || "refused" });

/** Nobody can say whether it arrived: the answer did not come, or not in time. */
export const UNSURE: NudgeOutcome = { kind: "unsure", said: "unsure" };

/**
 * What the dispatch's end says, or null while it has none.
 *
 * ⚠ ONLY `done` IS SUCCESS, and only a status in which nothing reached the session says "nothing was sent"
 * (`refused`, `expired`). `needs-attention` (`SUBMIT_UNCONFIRMED`, `AGENT_SILENT`), `failed` and a status this page
 * does not know may all have typed it.
 *
 * ⚠ A REFUSAL BY THE AGENT SAYS SO ONLY FOR A CODE IT GIVES BEFORE IT TYPES. `SEND_INPUT_CHANGED`,
 * `TMUX_PANE_IN_MODE` and `SEND_FOREGROUND_CHANGED` also come after the paste, with the sentence in the input box.
 */
export function nudgeOutcome(dispatch: NudgeDispatch): NudgeOutcome | null {
  switch (dispatch.status) {
    case "queued":
    case "sent":
      return null;
    case "done":
      return { kind: "reading", said: "reading" };
    case "refused":
      return dispatch.sentAt === null || (dispatch.code !== null && dispatch.code in REFUSED) ? refused(dispatch.code) : UNSURE;
    case "expired":
      // It never left the queue: the notes were read meanwhile (`NOTES_READ`), or nothing could run it in time.
      return refused(dispatch.code !== null && dispatch.code in REFUSED ? dispatch.code : "NUDGE_NOT_SENT");
    default:
      return UNSURE;
  }
}

/** What a request that failed says. The server refuses with 4xx before anything is typed; no answer, or a 5xx, says nothing about that. */
export function nudgeFailure(cause: unknown): NudgeOutcome {
  return cause instanceof ApiError && cause.statusCode >= 400 && cause.statusCode < 500 ? refused(cause.code) : UNSURE;
}
