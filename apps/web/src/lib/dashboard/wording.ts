/**
 * Server error codes → the sentence the operator reads.
 *
 * ONE MAP, BECAUSE THE BRANCHES ARE THE CONTRACT. The API answers with a stable code
 * plus prose, and the app branches on the code and never on the message (AGENTS.md) —
 * so every screen that can be answered `FORBIDDEN` or `HOST_NOT_FOUND` has to agree
 * about what those mean. Written per screen they drift, and there are now three
 * screens that can hit exactly these four outcomes: the host list, the install
 * dialog, and the sidebar's own add/remove.
 *
 * A code this does not know deliberately falls through to the generic wording rather
 * than showing the code: an unrecognised failure is not more actionable in English
 * with a `SNAKE_CASE` token in it.
 */
import type { Messages } from "#lib/i18n/messages.js";
import { errorCode } from "./api";
import type { RelayMessages } from "./terminal-relay";

/** For a code already in hand — a recorded one, e.g. the feed's last failure. */
export function codeMessage(code: string | null, t: Messages): string {
  if (code === "FORBIDDEN") return t.dash.error.forbidden;
  if (code === "HOST_NOT_FOUND") return t.dash.error.notFound;
  if (code === "NETWORK_ERROR") return t.dash.error.offline;
  if (code === "TEXT_NOT_STORABLE") return t.dash.error.textNotStorable;
  if (code === "TEXT_TOO_COMPLEX") return t.dash.error.textTooComplex;
  // An install code or a token of a host that receives credentials would hand them to whoever holds it.
  if (code === "HOST_HOLDS_CREDENTIALS") return t.hostCredentials.hostHolds;
  if (code === "TAG_GRANTS_CREDENTIALS") return t.hostCredentials.errors.TAG_GRANTS_CREDENTIALS;
  // The agent would not press a person's answer: the dialog on the screen may be another question.
  // No screen sends such an answer yet (`POST /terminal/:hostId/sessions/keys` with `askId`): the
  // card that does reads the request's failed code (`GET /terminal/dispatches/:dispatchId`) here.
  if (code === "ASK_IN_TERMINAL") return t.dash.error.answerInTerminal;
  return t.dash.error.generic;
}

/** The same map, straight from a thrown cause. */
export function causeMessage(cause: unknown, t: Messages): string {
  return codeMessage(errorCode(cause), t);
}

/**
 * Agent-update failures, which name the HOST's condition rather than the request's.
 *
 * ⚠ THIS EXISTED TWICE AND THE TWO COPIES HAD ALREADY DIVERGED. `/hosts` handled
 * `NO_CANARY`; the host detail page did not, so the same failure read as a generic
 * error on one screen and as an explanation on the other. The sidebar would have
 * been a third copy — hence one function, called by three callers.
 */
export function agentUpdateMessage(cause: unknown, t: Messages): string {
  const code = errorCode(cause);
  if (code === "HOST_OFFLINE") return t.dash.agent.offline;
  if (code === "AGENT_RELEASE_UNAVAILABLE" || code === "AGENT_RELEASE_INVALID") return t.dash.agent.noRelease;
  if (code === "NO_CANARY") return t.dash.agent.noCanary;
  return causeMessage(cause, t);
}

/**
 * The notices the terminal relay writes into a pane, in the page's current language.
 *
 * `failed` wraps the relay's own reason, which is a protocol string and stays as the server
 * wrote it; the sentence around it is what the reader needs in their language.
 */
export function relayMessages(t: Messages): RelayMessages {
  return {
    reconnecting: t.dash.terminal.reconnecting,
    hostOffline: t.dash.terminal.hostOffline,
    accessEnded: t.pdmux.pane.accessEnded,
    restored: t.dash.terminal.restored,
    dropped: (bytes: number) => t.dash.terminal.dropped.replace("{count}", String(bytes)),
    failed: (message: string) => t.dash.terminal.failed.replace("{message}", message),
    sessionMissing: t.pdmux.pane.restoredMissing,
    sessionMissingViewer: t.pdmux.pane.restoredMissingViewer,
    paneAccessEnded: t.pdmux.pane.shareEnded,
  };
}
