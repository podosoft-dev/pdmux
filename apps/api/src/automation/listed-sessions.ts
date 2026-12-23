import type { MuxSession } from "@pdmux/protocol";

import { HEARTBEAT_SESSIONS_MAX } from "./off-life";
import { sessionKeyOf, type DispatchBackend } from "./session-dispatch.service";

/** What a host's report says of its sessions (`heartbeat` in `@pdmux/protocol`). */
export interface ListedSessions {
  sessions?: readonly MuxSession[] | undefined;
  nativeListed?: boolean | undefined;
}

/**
 * Whether a session of `backend` that this report does not name has ended. ⚠ NOT NAMED IS OFTEN "NOT KNOWN".
 *
 * - tmux: the agent keeps sending the last list it read while tmux does not answer, so a stalled tmux ends nothing, and a list without
 *   the session means that it ended.
 * - native: the agent leaves native sessions out of a report when the session engine does not answer. A report proves that the engine
 *   answered only when it names at least one native session or says so (`nativeListed`, from agent 0.1.54). `nativeListed: false`
 *   overrules the list: one of the host's engines answered and another, which may hold the session, did not.
 * - a list at the protocol's cap may have been cut, so it ends nothing.
 *
 * What nothing proves the end of goes by its own lifetime.
 */
export function endedUnlessListed({ sessions = [], nativeListed }: ListedSessions, backend: DispatchBackend): boolean {
  if (sessions.length >= HEARTBEAT_SESSIONS_MAX) return false;
  return backend === "tmux" || (nativeListed ?? sessions.some((session) => sessionKeyOf(session, "native") !== null));
}
