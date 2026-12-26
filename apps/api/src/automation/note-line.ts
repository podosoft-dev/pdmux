import { isNoteLine } from "@pdmux/core";
import type { DispatchAction, DispatchVia } from "./session-dispatch.service";

export { isNoteLine, noteCommand, noteLine } from "@pdmux/core";

/**
 * Whether a dispatch is a person's request that the session read its notes, which passes the session's own
 * automated-input switch and NOTHING ELSE: the server's setting, the fleet's pause, the host's switch, a lease and
 * every check the agent makes hold as for any other.
 *
 * ⚠ ONLY THE FIXED SENTENCE, SUBMITTED, FROM THE BROWSER. `noteNudge` is set by the one route that refuses API keys
 * (`POST /notes/nudge`); an MCP caller and a workflow have another `via`. Judged again when the row goes out.
 */
export function isNoteNudge(input: { action: DispatchAction; via: DispatchVia; noteNudge?: boolean | undefined; text?: string | undefined; submit?: boolean | undefined }): boolean {
  return input.noteNudge === true && input.via === "web" && input.action === "send" && input.submit !== false && isNoteLine(input.text);
}
