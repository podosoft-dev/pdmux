
import type { MuxAsk } from "@pdmux/protocol";

import type { DispatchAction, DispatchVia } from "./session-dispatch.service";

/** The shape of `askId`: the id the agent gave one occurrence of a question (`muxAsk.id`, a contract field of the
 * same-question stream). Printable ASCII, at most 128 characters. */
const ASK_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

/** The SHA-256 of what identifies an ask, in hex, as the agent builds it. */
export function askIdOf(ask: MuxAsk): string | undefined {
  // ⚠ `id` IS NOT IN THIS BRANCH'S CONTRACT: until the same-question stream adds it to `muxAsk`, the schema drops it
  // and no answer passes a lease here. Read without widening the type.
  const id: unknown = "id" in ask ? ask.id : undefined;
  return typeof id === "string" && ASK_ID_PATTERN.test(id) ? id : undefined;
}

/**
 * The digest a dispatch may pass a lease held by somebody else with, or undefined.
 *
 * ⚠ A PERSON'S ANSWER TO THE CLI'S OWN QUESTION DOES NOT STOP A RUN, wherever it is given. A
 * person signed in through the browser (`personAnswer`: no API key, decided where the request
 * came in) who sends keys naming the question they were shown answers it, as keys typed in a
 * pdmux terminal while the CLI asks do. Anything else under a lease is refused as before: an
 * API key, an MCP caller, a prompt, keys without the question's digest.
 */
export function answerAskIdOf(input: { action: DispatchAction; via: DispatchVia; personAnswer?: boolean | undefined; askId?: string | undefined }): string | undefined {
  if (input.personAnswer !== true || input.via !== "web" || input.action !== "keys") return undefined;
  return input.askId !== undefined && ASK_ID_PATTERN.test(input.askId) ? input.askId : undefined;
}

/** Whether `digest` names the question the server last saw the session's CLI ask; false when either is missing. */
export function answersAsk(digest: string | undefined, ask: MuxAsk | null | undefined): boolean {
  if (digest === undefined || !ask) return false;
  return askIdOf(ask) === digest;
}
