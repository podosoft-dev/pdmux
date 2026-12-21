/**
 * Renaming a session, shared by the rename dialog and the list column's inline rename: one call,
 * one reading of the agent's refusal codes.
 */
import type { TerminalSlot } from "@pdmux/core";
import type { Messages } from "#lib/i18n/messages.js";
import { errorCode, terminalApi } from "./api.js";

export interface RenameCopy {
  duplicate: string;
  missing: string;
  engineUpdate: string;
  update: string;
  /** The host is not connected, in the words the rest of the app has for it. */
  offline: string;
  failed: string;
}

export interface RenamedSession {
  hostId: string;
  sessionId?: string;
  tmuxId?: string;
  name: string;
}

/** The rename's own words, and the app's for a host that is not connected. */
export function renameCopy(t: Messages): Messages["sessionRename"] & RenameCopy {
  return { ...t.sessionRename, offline: t.dash.agent.offline };
}

/** The words for a failed rename, by the error envelope's code. */
export function renameErrorText(code: string | null | undefined, copy: RenameCopy): string {
  if (code === "SESSION_EXISTS") return copy.duplicate;
  if (code === "SESSION_NOT_FOUND") return copy.missing;
  if (code === "SESSION_ENGINE_UPDATE_REQUIRED") return copy.engineUpdate;
  if (code === "SESSION_RENAME_UNSUPPORTED" || code === "NATIVE_SESSIONS_UNSUPPORTED") return copy.update;
  if (code === "HOST_OFFLINE") return copy.offline;
  return copy.failed;
}

/** Whether `slot` names its session by a stable id, which a rename needs. */
export function canRename(slot: TerminalSlot | null | undefined): slot is TerminalSlot {
  return Boolean(slot && (slot.sessionId || slot.tmuxId));
}

/** Rename the session; resolves to what was renamed, or rejects with the words to show. */
export async function renameSession(slot: TerminalSlot, name: string, copy: RenameCopy): Promise<RenamedSession> {
  try {
    const result = await terminalApi.rename(slot.hostId, slot.sessionId, name, slot.tmuxId);
    return { hostId: slot.hostId, name: result.name, ...(slot.tmuxId ? { tmuxId: slot.tmuxId } : { sessionId: slot.sessionId }) };
  } catch (cause: unknown) {
    throw new Error(renameErrorText(errorCode(cause), copy), { cause });
  }
}
