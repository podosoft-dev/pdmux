import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { QueueReasonView } from "./types";

type Copy = Messages["workflows"];

/**
 * The sentence for why a queued run is not running. The code is for the program: a person reads a sentence, and a
 * code this build does not know (a newer API) gives none rather than the code itself. A reason without its numbers
 * (a run shared with the reader's team) says the same without them.
 */
export function queueReasonSentence(reason: QueueReasonView | null | undefined, copy: Copy): string | null {
  if (!reason) return null;
  switch (reason.code) {
    case "OWNER_LIMIT":
      if (reason.limit === undefined || reason.open === undefined) return copy.queueReason.ownerLimitShared;
      return fmt(copy.queueReason.ownerLimit, { limit: reason.limit, open: reason.open });
    case "WORKFLOW_LIMIT":
      if (reason.limit === undefined || reason.open === undefined) return copy.queueReason.workflowLimitShared;
      return fmt(copy.queueReason.workflowLimit, { limit: reason.limit, open: reason.open });
    case "WORKFLOWS_OFF": return copy.queueReason.workflowsOff;
    case "DRAINING": return copy.queueReason.draining;
    default: return null;
  }
}
