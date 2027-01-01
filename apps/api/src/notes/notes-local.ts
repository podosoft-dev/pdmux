import { cutText, textLength } from "@pdmux/core";
import { LOCAL_NOTE_TARGETS_MAX, LOCAL_NOTES_SENT_MAX, type AgentLocalRequest, type LocalNote, type LocalNoteFate, type LocalNoteTarget, type LocalNoteTargetEntry } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import type { AgentLocalService, LocalAnswer, LocalCaller } from "../agents/agent-local.service";
import type { AuditEntry } from "../audit/audit-events";
import { sessionIdOf } from "../terminal/session-id";
import type { SentNote } from "./note-sent";
import type { WakeFailure } from "./note-wake";
import type { NoteSessionRef, NoteTarget, NoteView, SessionNotesService } from "./session-notes.service";

/**
 * Session notes from a shell: `pdmux-agent note list|ack|who|send|reply|sent|wait` in a session
 * asks its agent, and the agent asks here as that session (`agents/agent-local.service.ts`). A
 * session reads and marks only its own notes; it sends to a running session of its organization,
 * named by id, by a claim that session holds or by a note it left here, and is told which sessions
 * those are (`noteTargets`), how the one it wrote to was, and what became of its notes (`noteSent`).
 *
 * ⚠ NOT A WORD OF A NOTE IN AN ERROR OR THE AUDIT. The local service logs an unexpected
 * error's text, so every refusal here is an `AppException` with fixed words, and a send is
 * audited with its target, kind and length.
 */

type NoteOps = Pick<SessionNotesService, "list" | "ack" | "send" | "targets" | "sessionSender" | "receiverNow" | "sent" | "replyTarget">;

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

function fateOf(note: SentNote, wakeFailed: WakeFailure | undefined): LocalNoteFate {
  const { at, ...rest } = note;
  return { ...rest, ...(at === null ? {} : { at }), ...(wakeFailed ? { wakeFailed } : {}) };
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
 * another), the holder of a claim, or the sender of a note the caller received. Exactly one.
 */
async function targetOf(caller: LocalCaller, to: LocalNoteTarget, claims: NoteClaims, notes: NoteOps): Promise<NoteSessionRef> {
  const bySession = to.sessionId !== undefined || to.tmuxId !== undefined;
  if (to.claimId !== undefined || to.noteId !== undefined) {
    if (bySession || to.backend !== undefined || to.hostId !== undefined) throw invalidTarget();
    if (to.noteId === undefined) return claims.holderOf(caller.organizationId, to.claimId ?? "");
    if (to.claimId !== undefined) throw invalidTarget();
    return notes.replyTarget(caller.organizationId, refOf(caller), to.noteId);
  }
  if (to.sessionId !== undefined && to.tmuxId === undefined && (to.backend ?? "native") === "native") {
    return { hostId: to.hostId ?? caller.hostId, backend: "native", sessionKey: sessionIdOf(to.sessionId) };
  }
  if (to.tmuxId !== undefined && to.sessionId === undefined && (to.backend ?? "tmux") === "tmux") {
    return { hostId: to.hostId ?? caller.hostId, backend: "tmux", sessionKey: to.tmuxId };
  }
  throw invalidTarget();
}

function invalidTarget(): AppException {
  return new AppException("NOTE_TARGET_INVALID", "Name one session (a session id or a tmux id), one claim or one note.", 400);
}

/**
 * Registers `noteList`, `noteAck`, `noteTargets`, `noteSend` and `noteSent`. `connected` says whether a host's agent is
 * connected now; `wakes` whether pdmux wakes a session for a note by itself (`NoteWake.wakesFor`), and `mayWake` whether
 * notes may wake the session that asks (`NoteWake.mayWake`). `counted`: it asked for the count alone, as the CLI's own means do.
 * `failedWakes` names the waiting notes whose session pdmux tried to wake and could not (`NoteWake.failedFor`).
 */
export function registerNoteOperations(
  local: AgentLocalService,
  notes: NoteOps,
  claims: NoteClaims,
  audit: (entry: AuditEntry) => Promise<void>,
  connected: (hostId: string) => boolean,
  wakes: (organizationId: string, to: NoteSessionRef, noteId: string) => Promise<boolean | undefined>,
  mayWake?: (organizationId: string, ref: NoteSessionRef, unread: number, counted: boolean) => Promise<boolean | undefined>,
  failedWakes?: (organizationId: string, noteIds: readonly string[]) => Promise<Map<string, WakeFailure>>,
): void {
  local.register("noteList", async (caller, request: AgentLocalRequest): Promise<LocalAnswer> => {
    const input = payload(request.noteList, "noteList");
    const listed = await notes.list(caller.organizationId, refOf(caller), {
      ...(input.unreadOnly !== undefined ? { unreadOnly: input.unreadOnly } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    const may = await mayWake?.(caller.organizationId, refOf(caller), listed.unread, input.limit === 0);
    return {
      code: "ok", message: "",
      noteList: {
        notes: listed.notes.map(noteOf), unread: listed.unread, more: listed.more,
        ...(listed.newestAt === undefined ? {} : { newestAt: listed.newestAt }),
        ...(may === undefined ? {} : { mayWake: may }),
      },
    };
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
    const to = await targetOf(caller, input.to, claims, notes);
    const from = await notes.sessionSender(caller.organizationId, refOf(caller));
    // Before the note is taken: afterwards the session may have ended, and the sender would hear nothing.
    const receiver = await notes.receiverNow(caller.organizationId, to, connected);
    const sent = await notes.send(caller.organizationId, to, from, input.text);
    await audit({
      action: "note.send",
      actorId: null,
      actorName: cutText(from.name, 255),
      targetType: "session",
      targetId: `${to.hostId}/${to.backend}/${to.sessionKey}`,
      metadata: { via: "agent", hostId: caller.hostId, backend: caller.backend, session: caller.sessionKey, toHostId: to.hostId, kind: sent.kind, length: textLength(sent.text), ...(input.to.noteId !== undefined ? { replyTo: input.to.noteId } : {}) },
    });
    if (!receiver) return { code: "ok", message: "", noteSend: { id: sent.id } };
    // Asked of the note as it was left: by the organization's default, when it came decides too.
    const woken = await wakes(caller.organizationId, to, sent.id);
    return { code: "ok", message: "", noteSend: { id: sent.id, receiver: { ...receiver, ...(woken === undefined ? {} : { wakes: woken }) } } };
  });

  local.register("noteSent", async (caller, request) => {
    const input = payload(request.noteSent, "noteSent");
    const found = await notes.sent(caller.organizationId, refOf(caller), input.ids, LOCAL_NOTES_SENT_MAX);
    const waiting = found.notes.filter((note) => note.fate === "waiting").map((note) => note.id);
    const failed = waiting.length > 0 ? await failedWakes?.(caller.organizationId, waiting) : undefined;
    return { code: "ok", message: "", noteSent: { notes: found.notes.map((note) => fateOf(note, failed?.get(note.id))), more: found.more } };
  });
}
