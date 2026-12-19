import { cutText, textLength } from "@pdmux/core";
import { LOCAL_NOTE_TARGETS_MAX, type AgentLocalRequest, type LocalNote, type LocalNoteTarget, type LocalNoteTargetEntry } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import type { AgentLocalService, LocalAnswer, LocalCaller } from "../agents/agent-local.service";
import type { AuditEntry } from "../audit/audit-events";
import type { NoteSessionRef, NoteTarget, NoteView, SessionNotesService } from "./session-notes.service";

/**
 * Session notes from a shell: `pdmux-agent note list|ack|who|send` in a session asks its agent,
 * and the agent asks here as that session (`agents/agent-local.service.ts`). A session reads
 * and marks only its own notes; it sends to a running session of its organization, named by
 * id or by a claim that session holds, and is told which sessions those are (`noteTargets`).
 *
 * ⚠ NOT A WORD OF A NOTE IN AN ERROR OR THE AUDIT. The local service logs an unexpected
 * error's text, so every refusal here is an `AppException` with fixed words, and a send is
 * audited with its target, kind and length.
 */

type NoteOps = Pick<SessionNotesService, "list" | "ack" | "send" | "targets" | "sessionSender">;

/** The claim's holder, for a note "to whoever holds this claim". */
export interface NoteClaims {
  holderOf(organizationId: string, claimId: string): Promise<NoteSessionRef>;
}

function refOf(caller: LocalCaller): NoteSessionRef {
  return { hostId: caller.hostId, backend: caller.backend, sessionKey: caller.sessionKey };
}

function payload<T>(value: T | undefined, op: string): T {
  if (value === undefined) throw new AppException("LOCAL_REQUEST_INVALID", `A ${op} request carries no ${op}.`, 400);
  return value;
}

function noteOf(view: NoteView): LocalNote {
  return { id: view.id, from: { kind: view.from.kind, name: view.from.name }, kind: view.kind, text: view.text, createdAt: view.createdAt };
}

/** A session as `noteTargets` lists it: its address is what `noteSend.to` takes (`targetOf`). */
function entryOf(caller: LocalCaller, target: NoteTarget): LocalNoteTargetEntry {
  return {
    name: target.name,
    hostLabel: target.hostLabel,
    hostId: target.hostId,
    session: target.backend === "tmux" ? { backend: "tmux", tmuxId: target.sessionKey } : { backend: "native", sessionId: target.sessionKey },
    self: target.hostId === caller.hostId && target.backend === caller.backend && target.sessionKey === caller.sessionKey,
  };
}

/**
 * The session a target names: a session by id (on the caller's host unless `hostId` says
 * another), or the holder of a claim. Exactly one of the two.
 */
async function targetOf(caller: LocalCaller, to: LocalNoteTarget, claims: NoteClaims): Promise<NoteSessionRef> {
  const bySession = to.sessionId !== undefined || to.tmuxId !== undefined;
  if (to.claimId !== undefined) {
    if (bySession || to.backend !== undefined || to.hostId !== undefined) throw invalidTarget();
    return claims.holderOf(caller.organizationId, to.claimId);
  }
  if (to.sessionId !== undefined && to.tmuxId === undefined && (to.backend ?? "native") === "native") {
    return { hostId: to.hostId ?? caller.hostId, backend: "native", sessionKey: to.sessionId };
  }
  if (to.tmuxId !== undefined && to.sessionId === undefined && (to.backend ?? "tmux") === "tmux") {
    return { hostId: to.hostId ?? caller.hostId, backend: "tmux", sessionKey: to.tmuxId };
  }
  throw invalidTarget();
}

function invalidTarget(): AppException {
  return new AppException("NOTE_TARGET_INVALID", "Name one session (a session id or a tmux id) or one claim.", 400);
}

/** Registers `noteList`, `noteAck`, `noteTargets` and `noteSend`. */
export function registerNoteOperations(local: AgentLocalService, notes: NoteOps, claims: NoteClaims, audit: (entry: AuditEntry) => Promise<void>): void {
  local.register("noteList", async (caller, request: AgentLocalRequest): Promise<LocalAnswer> => {
    const input = payload(request.noteList, "noteList");
    const listed = await notes.list(caller.organizationId, refOf(caller), {
      ...(input.unreadOnly !== undefined ? { unreadOnly: input.unreadOnly } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    return { code: "ok", message: "", noteList: { notes: listed.notes.map(noteOf), unread: listed.unread, more: listed.more, ...(listed.newestAt === undefined ? {} : { newestAt: listed.newestAt }) } };
  });

  local.register("noteAck", async (caller, request) => {
    const input = payload(request.noteAck, "noteAck");
    const marked = await notes.ack(caller.organizationId, refOf(caller), input.ids, "session");
    return { code: "ok", message: "", noteAck: { marked } };
  });

  local.register("noteTargets", async (caller, request) => {
    const input = payload(request.noteTargets, "noteTargets");
    const found = await notes.targets(caller.organizationId, caller.hostId, input, LOCAL_NOTE_TARGETS_MAX);
    return { code: "ok", message: "", noteTargets: { targets: found.targets.map((target) => entryOf(caller, target)), more: found.more } };
  });

  local.register("noteSend", async (caller, request) => {
    const input = payload(request.noteSend, "noteSend");
    const to = await targetOf(caller, input.to, claims);
    const from = await notes.sessionSender(caller.organizationId, refOf(caller));
    const sent = await notes.send(caller.organizationId, to, from, input.text);
    await audit({
      action: "note.send",
      actorId: null,
      actorName: cutText(from.name, 255),
      targetType: "session",
      targetId: `${to.hostId}/${to.backend}/${to.sessionKey}`,
      metadata: { via: "agent", hostId: caller.hostId, backend: caller.backend, session: caller.sessionKey, toHostId: to.hostId, kind: sent.kind, length: textLength(sent.text) },
    });
    return { code: "ok", message: "", noteSend: { id: sent.id } };
  });
}
