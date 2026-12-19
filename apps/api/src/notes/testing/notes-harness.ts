import { AppException } from "../../common/app-exception";
import { Host } from "../../hosts/host.entity";
import { claimsHarness, type ClaimsHarness } from "../../claims/testing/claims-harness";
import { SessionNote, SessionNoteMute } from "../session-note.entity";
import { SessionNotesService, type NoteSessionRef } from "../session-notes.service";

export interface NotesHarness extends ClaimsHarness {
  notes: SessionNotesService;
  /** The organizations' `sessionNoteRetentionDays`, all of them one. A test may change it as a person would. */
  retention: { days: number };
  /** Every `notes.changed` the notes service published, by scope. */
  notesPublished: string[];
  noteRows(): Promise<SessionNote[]>;
  muteRows(): Promise<SessionNoteMute[]>;
}

/**
 * The claims harness (a real SQLite database with every entity, two hosts in `ORG` and one in
 * `OTHER_ORG`, one clock) with a `SessionNotesService` over the same database, wired to the
 * claims service as the server wires it.
 *
 * `retentionDays` is 0 unless a test says otherwise: the rows are then the notes sessions can receive
 * and nothing else, which is what the specs of delivery count. `note-retention.spec.ts` covers the rest.
 */
export async function notesHarness(retentionDays = 0): Promise<NotesHarness> {
  const claims = await claimsHarness();
  const hosts = claims.db.getRepository(Host);
  const notesPublished: string[] = [];
  const retention = { days: retentionDays };
  const notes = new SessionNotesService(
    claims.db.getRepository(SessionNote),
    claims.db.getRepository(SessionNoteMute),
    {
      async get(organizationId, hostId) {
        const host = await hosts.findOne({ where: { id: hostId, organizationId } });
        if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
        return host;
      },
      reported: (organizationId, label) => hosts.find({ where: { organizationId, ...(label !== undefined ? { label } : {}) }, order: { sortOrder: "ASC", label: "ASC" } }),
    },
    { publishNotesChanged: (scope) => notesPublished.push(scope) },
    async () => retention.days,
    () => claims.clock.now,
  );
  claims.service.setNotes(notes);
  return Object.assign(claims, {
    notes,
    notesPublished,
    retention,
    noteRows: () => claims.db.getRepository(SessionNote).find({ order: { createdAt: "ASC" } }),
    muteRows: () => claims.db.getRepository(SessionNoteMute).find(),
  });
}

export const ref = (hostId: string, backend: "tmux" | "native", sessionKey: string): NoteSessionRef => ({ hostId, backend, sessionKey });
