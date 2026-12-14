import { AppException } from "../../common/app-exception";
import { Host } from "../../hosts/host.entity";
import { claimsHarness, type ClaimsHarness } from "../../claims/testing/claims-harness";
import { SessionNote, SessionNoteMute } from "../session-note.entity";
import { SessionNotesService, type NoteSessionRef } from "../session-notes.service";

export interface NotesHarness extends ClaimsHarness {
  notes: SessionNotesService;
  /** Every `notes.changed` the notes service published, by scope. */
  notesPublished: string[];
  noteRows(): Promise<SessionNote[]>;
  muteRows(): Promise<SessionNoteMute[]>;
}

/**
 * The claims harness (a real SQLite database with every entity, two hosts in `ORG` and one in
 * `OTHER_ORG`, one clock) with a `SessionNotesService` over the same database, wired to the
 * claims service as the server wires it.
 */
export async function notesHarness(): Promise<NotesHarness> {
  const claims = await claimsHarness();
  const hosts = claims.db.getRepository(Host);
  const notesPublished: string[] = [];
  const notes = new SessionNotesService(
    claims.db.getRepository(SessionNote),
    claims.db.getRepository(SessionNoteMute),
    {
      async get(organizationId, hostId) {
        const host = await hosts.findOne({ where: { id: hostId, organizationId } });
        if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return host;
      },
    },
    { publishNotesChanged: (scope) => notesPublished.push(scope) },
    () => claims.clock.now,
  );
  claims.service.setNotes(notes);
  return Object.assign(claims, {
    notes,
    notesPublished,
    noteRows: () => claims.db.getRepository(SessionNote).find({ order: { createdAt: "ASC" } }),
    muteRows: () => claims.db.getRepository(SessionNoteMute).find(),
  });
}

export const ref = (hostId: string, backend: "tmux" | "native", sessionKey: string): NoteSessionRef => ({ hostId, backend, sessionKey });
