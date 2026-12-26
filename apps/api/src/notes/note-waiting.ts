import { backgroundLeft, type NoteSenderKind } from "@pdmux/core";
import type { MuxActivity, MuxSession } from "@pdmux/protocol";
import { In, IsNull, type Repository } from "typeorm";

import { sessionKeyOf } from "../automation/session-dispatch.service";
import { cutText } from "../common/text-cut";
import { fill, noticeText } from "../notifications/notice-copy";
import { sessionTarget } from "../notifications/notice-subject";
import type { PdmuxNotices } from "../notifications/pdmux-notices";
import { plainText } from "../notifications/program-notices";
import { hostClock, type HostClock } from "../hosts/host-clock";
import { deliverableAt } from "./note-lifetime";
import { sessionSenderKey, type NoteSessionRef } from "./note-session";
import type { SessionNote, SessionNoteMute } from "./session-note.entity";

/** A host as a beat names it, with the beat's two times (`hostClock`). */
export interface NoteBeatHost {
  id: string;
  label: string;
  organizationId: string;
  /** When the host made the report, by its own clock, in epoch seconds. */
  reportedAt: number;
  /** When the server got it, in ms. */
  receivedAt: number;
}

/** A note that waits, without its text: nothing that calls or wakes has a use for it. */
export type WaitingNote = Pick<SessionNote, "id" | "backend" | "sessionKey" | "senderName" | "createdAt" | "personToldAt" | "wakesByDefault">;

/** The session of a beat, as notes name it; null when the beat gives it no id. */
export function noteSessionOf(hostId: string, session: MuxSession): NoteSessionRef | null {
  const backend = session.backend ?? "tmux";
  const sessionKey = sessionKeyOf(session, backend);
  return sessionKey === null ? null : { hostId, backend, sessionKey };
}

/** Whose notes call a person, and whose may wake the session. ⚠ PDMUX'S OWN OVERLAP NOTE DOES NEITHER, and nobody has to be called to a person's own words. */
export const CALLING: readonly NoteSenderKind[] = ["session", "run"];
export const WAKING: readonly NoteSenderKind[] = ["session", "run", "person"];

/**
 * The unread notes that senders of these kinds left for a host's sessions (or for `ref` alone), oldest first, as long as
 * the session can receive them.
 */
export function waitingNotes(notes: Repository<SessionNote>, organizationId: string, hostId: string, now: number, from: readonly NoteSenderKind[], ref?: NoteSessionRef): Promise<WaitingNote[]> {
  return notes.find({
    where: { organizationId, hostId, ...(ref ?? {}), senderKind: In(from), readAt: IsNull(), sessionEndedAt: IsNull(), ...deliverableAt(now) },
    select: { id: true, backend: true, sessionKey: true, senderName: true, createdAt: true, personToldAt: true, wakesByDefault: true },
    order: { createdAt: "ASC", id: "ASC" },
  });
}

/** A host's waiting notes by their session (`sessionSenderKey`), each in the order given. */
export function waitingBySession(hostId: string, notes: readonly WaitingNote[]): Map<string, WaitingNote[]> {
  const out = new Map<string, WaitingNote[]>();
  for (const note of notes) {
    const key = sessionSenderKey({ hostId, backend: note.backend, sessionKey: note.sessionKey });
    out.set(key, [...(out.get(key) ?? []), note]);
  }
  return out;
}

/** How long a note waits in a session that does nothing before a person is told. */
export const NOTE_CALL_AFTER_MS = 60_000;

/** The states in which nothing in the session goes on that could come to read a note. */
const AT_REST: ReadonlySet<string> = new Set(["idle", "shell", "program"]);

/**
 * Whether nothing in the session will read a note by itself. An idle CLI whose subagents still work goes on by
 * itself. ⚠ A SESSION ITS AGENT SAYS NOTHING ABOUT (`unknown`, or no activity at all) IS NOT "AT REST": it may be
 * hard at work.
 */
function atRest(activity: MuxActivity | undefined): activity is MuxActivity {
  return activity !== undefined && AT_REST.has(activity.state) && backgroundLeft(activity, "agents") === 0;
}

/** Longest a session's, host's or sender's name is in the notice. */
const NAME_MAX = 80;

/** A name as a notice shows it: one line of plain text, cut between characters. */
function shown(name: string): string {
  const cut = cutText(plainText(name, 1024), NAME_MAX);
  return cut.truncated ? `${cut.text}…` : cut.text;
}

/** A notice that stands: its feed id, and the notes it was about. */
interface Told {
  organizationId: string;
  id: string;
  notes: ReadonlySet<string>;
}

/**
 * Tells a person that a note waits in a session that does nothing (`note.waiting`): a note types nothing, so it waits
 * there until somebody does. Reads every beat, and tells once per session and newest note.
 *
 * ⚠ TOLD ONCE, WHATEVER RESTARTS AND HOWEVER MANY PROCESSES READ THE BEAT: the notes are marked (`personToldAt`) with
 * a condition before the notice goes out, and only the process that marked one sends it. A notice lost right after
 * the mark is not sent again; the count on the session's row still says it.
 *
 * ⚠ THE TEXT IS NOT IN THE NOTICE, NOT EVEN READ HERE. The names are another session's words: plain text, cut.
 */
export class NoteWaiting {
  /** Per host and session: since when it has been at rest, for an agent that does not say since when. */
  private readonly resting = new Map<string, Map<string, number>>();
  /** Per host and session: the notice that stands in the feed, which is in this process's memory as well. */
  private readonly told = new Map<string, Map<string, Told>>();

  constructor(
    private readonly notes: Repository<SessionNote>,
    private readonly mutes: Repository<SessionNoteMute>,
    private readonly notices: Pick<PdmuxNotices, "emit" | "withdraw">,
    private readonly now: () => number = Date.now,
  ) {}

  async noteHeartbeat(host: NoteBeatHost, sessions: readonly MuxSession[]): Promise<void> {
    const now = this.now();
    const resting = this.rest(host.id, sessions, now, hostClock(host.reportedAt, host.receivedAt));
    const waiting = waitingBySession(host.id, await waitingNotes(this.notes, host.organizationId, host.id, now, CALLING));
    this.takeBack(host.id, sessions, waiting);
    if (waiting.size === 0) return;
    const off = new Set((await this.mutes.find({ where: { hostId: host.id } })).map(sessionSenderKey));
    for (const session of sessions) {
      const ref = noteSessionOf(host.id, session);
      const key = ref === null ? "" : sessionSenderKey(ref);
      const since = resting.get(key);
      const unread = waiting.get(key) ?? [];
      const [oldest] = unread.filter((note) => note.personToldAt === null);
      if (since === undefined || !oldest || off.has(key)) continue;
      if (now - Math.max(since, oldest.createdAt.getTime()) < NOTE_CALL_AFTER_MS) continue;
      await this.tell(host, session, key, unread, now);
    }
  }

  /** Since when each session at rest has been, by the server's clock: by its agent's word, or else by the first beat that showed it. */
  private rest(hostId: string, sessions: readonly MuxSession[], now: number, clock: HostClock): Map<string, number> {
    const before = this.resting.get(hostId);
    const resting = new Map<string, number>();
    for (const session of sessions) {
      const ref = noteSessionOf(hostId, session);
      if (ref === null || !atRest(session.activity)) continue;
      const key = sessionSenderKey(ref);
      const said = session.activity.since;
      resting.set(key, said !== undefined ? clock.toServer(said * 1000) : before?.get(key) ?? now);
    }
    this.resting.set(hostId, resting);
    return resting;
  }

  private async tell(host: NoteBeatHost, session: MuxSession, key: string, unread: readonly WaitingNote[], now: number): Promise<void> {
    const newest = unread.at(-1);
    if (!newest) return;
    const marked = await this.notes.update({ id: In(unread.map((note) => note.id)), readAt: IsNull(), personToldAt: IsNull() }, { personToldAt: new Date(now) });
    // Another process told it, or the session read them meanwhile.
    if (!marked.affected) return;
    const told = this.told.get(host.id) ?? new Map<string, Told>();
    this.told.set(host.id, told);
    const earlier = told.get(key);
    if (earlier) this.notices.withdraw(earlier.organizationId, earlier.id);
    told.set(key, { organizationId: host.organizationId, id: newest.id, notes: new Set(unread.map((note) => note.id)) });
    const names = { session: shown(session.name), host: shown(host.label), sender: shown(newest.senderName), count: unread.length };
    const { personal } = sessionTarget(host, session);
    // ⚠ NO `subject`: workflows do not start on this, so a note cannot set one off.
    await this.notices.emit({
      event: "note.waiting",
      ...noticeText(({ note: { waiting } }) => ({
        title: fill(unread.length > 1 ? waiting.titleMany : waiting.title, names),
        message: fill(unread.length > 1 ? waiting.messageMany : waiting.message, names),
      })),
      path: "/terminals",
      dedupeKey: `note.waiting:${newest.id}`,
      ...(personal ? { personal: { ...personal, id: newest.id } } : {}),
    });
  }

  /**
   * Takes a notice back once it says nothing a person has to do: none of its notes waits any more (read, marked by a
   * person, or the session ended), or the session works again.
   */
  private takeBack(hostId: string, sessions: readonly MuxSession[], waiting: ReadonlyMap<string, readonly WaitingNote[]>): void {
    const told = this.told.get(hostId);
    if (!told) return;
    const busy = new Set(sessions.flatMap((session) => {
      const ref = session.activity?.state === "busy" ? noteSessionOf(hostId, session) : null;
      return ref === null ? [] : [sessionSenderKey(ref)];
    }));
    for (const [key, notice] of told) {
      if (!busy.has(key) && (waiting.get(key) ?? []).some((note) => notice.notes.has(note.id))) continue;
      this.notices.withdraw(notice.organizationId, notice.id);
      told.delete(key);
    }
  }
}
