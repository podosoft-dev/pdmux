import type { Repository } from "typeorm";

import type { AgentIngestService } from "../agents/agent-ingest.service";
import type { AuditEntry } from "../audit/audit-events";
import type { SessionDispatch } from "../automation/session-dispatch.entity";
import type { SessionDispatchService } from "../automation/session-dispatch.service";
import type { PdmuxNotices } from "../notifications/pdmux-notices";
import { NoteNudge, type NoteLineHosts } from "./note-nudge";
import { NoteWaiting } from "./note-waiting";
import { NoteWake } from "./note-wake";
import type { SessionNote, SessionNoteMute } from "./session-note.entity";
import type { SessionNotesService } from "./session-notes.service";
import type { WakeDefaultSince } from "./wake-default";

/** What a note that waits can set off. */
export interface NoteCalls {
  nudge: NoteNudge;
  waiting: NoteWaiting;
  wake: NoteWake;
}

/**
 * Connects a note that waits with what reaches its session: each report of a host goes to the notice and to the wake,
 * and what either of the two typing ways queued is judged once more by its own rules just before it goes out.
 *
 * One function for the app and for its tests: connected by hand in both, the app's half could be left out unseen.
 */
export function connectNoteCalls(deps: {
  notes: Pick<SessionNotesService, "list">;
  hosts: NoteLineHosts;
  dispatches: SessionDispatchService;
  repos: { notes: Repository<SessionNote>; mutes: Repository<SessionNoteMute>; dispatches: Repository<SessionDispatch> };
  notices: Pick<PdmuxNotices, "emit" | "withdraw">;
  ingest: Pick<AgentIngestService, "setNoteCalls">;
  audit: (entry: AuditEntry) => Promise<void>;
  /** Since when the organization's default wakes a session (`wakeDefaultSince`). */
  defaultSince: (organizationId: string) => Promise<WakeDefaultSince>;
  now?: () => number;
  /** How long the person who pressed the button waits. */
  waitMs?: number;
}): NoteCalls {
  const nudge = new NoteNudge(deps.notes, deps.hosts, deps.dispatches, deps.waitMs, deps.now);
  const waiting = new NoteWaiting(deps.repos.notes, deps.repos.mutes, deps.notices, deps.now);
  const wake = new NoteWake(deps.repos, deps.hosts, deps.dispatches, deps.audit, deps.defaultSince, deps.now);
  deps.dispatches.setNoteLook((row) => (row.via === "note" ? wake.look(row) : nudge.look(row)));
  deps.ingest.setNoteCalls([waiting, wake]);
  return { nudge, waiting, wake };
}
