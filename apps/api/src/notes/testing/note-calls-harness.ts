import type { AgentDownstream, AgentTerminalAbility, MuxActivity, MuxSession } from "@pdmux/protocol";

import type { AuditEntry } from "../../audit/audit-events";
import { AutomationSlot } from "../../automation/automation-slot.entity";
import { AutomationSlots } from "../../automation/automation-slots";
import { SessionAutomation } from "../../automation/session-automation.entity";
import { SessionDispatch } from "../../automation/session-dispatch.entity";
import { SessionDispatchService, sessionKeyOf, type DispatchCaller, type DispatchTarget } from "../../automation/session-dispatch.service";
import { HOST_A, HOST_B, ORG } from "../../claims/testing/claims-harness";
import { AppException } from "../../common/app-exception";
import { FLEET_SETTING_DEFAULTS } from "../../fleet/fleet-settings";
import { Host } from "../../hosts/host.entity";
import { PdmuxNotices } from "../../notifications/pdmux-notices";
import { PersonalFeed } from "../../notifications/personal-feed";
import type { NotifyRequest } from "../../notify/notify-service";
import { NoteNudge } from "../note-nudge";
import { sessionSenderKey, type NoteSessionRef } from "../note-session";
import { NoteWaiting } from "../note-waiting";
import { NoteWake } from "../note-wake";
import { SessionNote, SessionNoteMute } from "../session-note.entity";
import type { NoteSender } from "../session-notes.service";
import { notesHarness, type NotesHarness } from "./notes-harness";

export const person: DispatchCaller = { id: "u-member", name: "Pat", via: "web" };

/** Another session of the organization, as `SessionNotesService.sessionSender` names it. */
export const writer = (name: string, hostId = HOST_B, key = "$9"): NoteSender => ({ kind: "session", key: sessionSenderKey({ hostId, backend: "tmux", sessionKey: key }), name: `${name} (build-02)`, sessionName: name });

/** One API process's part of it: what lives in memory, and a restart loses. */
export interface CallsProcess {
  dispatch: SessionDispatchService;
  waiting: NoteWaiting;
  wake: NoteWake;
  nudge: NoteNudge;
  feed: PersonalFeed;
  /** What the operator notifier was handed. */
  notified: NotifyRequest[];
  /** Dispatch ids the queue holds for this process. */
  queued: string[];
}

export interface CallsHarness extends NotesHarness, CallsProcess {
  /** Every text the agents typed into a session, by session. */
  typed: { to: string; text: string }[];
  frames: AgentDownstream[];
  audited: AuditEntry[];
  state: { serverOn: boolean; paused: boolean; connected: boolean };
  /** What the agent sees when it looks, if that is not what it last reported: the report is seconds old. */
  live: Map<string, string>;
  /** Another API process over the same database, or this one after a restart. */
  process(): CallsProcess;
  /** A host's report, in the order the ingest hands it on. */
  beat(hostId: string, sessions: MuxSession[], on?: CallsProcess): Promise<void>;
  /** Runs what the queue holds, and lets the agent answer. */
  drain(on?: CallsProcess): Promise<void>;
  wakes(): Promise<SessionDispatch[]>;
  dispatchRows(): Promise<SessionDispatch[]>;
}

/** A session with what its CLI does. `since` is when it began, on the harness's clock. */
export function doing(session: MuxSession, state: string, since: number, extra: Partial<MuxActivity> = {}): MuxSession {
  const ai = state !== "shell" && state !== "program";
  return { ...session, activity: { state, source: "hook", since: Math.floor(since / 1000), ...(ai ? { profile: "claude", program: "claude" } : {}), ...extra } as MuxActivity };
}

export const targetOf = (ref: NoteSessionRef): DispatchTarget => ({ backend: ref.backend, sessionKey: ref.sessionKey });

/**
 * The notes harness with everything a waiting note sets off, over the same SQLite database and clock: the real
 * dispatch service with its slots, the notice, the button and the wake, wired as `pdmux.services.ts` wires them.
 *
 * ⚠ THE AGENT HERE REFUSES WHAT THE REAL ONE REFUSES: it types a prompt only into an AI CLI it sees idle
 * (`agent/internal/agent/dispatch.go`, `readyForPrompt`), and the CLI is busy from then on.
 */
export async function callsHarness(retentionDays = 30): Promise<CallsHarness> {
  const h = await notesHarness(retentionDays);
  const { db, clock } = h;
  const typed: { to: string; text: string }[] = [];
  const frames: AgentDownstream[] = [];
  const audited: AuditEntry[] = [];
  const state = { serverOn: true, paused: false, connected: true };
  const live = new Map<string, string>();
  const hosts = {
    async get(organizationId: string, id: string): Promise<Host> {
      const host = await db.getRepository(Host).findOne({ where: { id, organizationId } });
      if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      return host;
    },
  };
  const answers: (() => Promise<void>)[] = [];
  const process = (): CallsProcess => {
    const queued: string[] = [];
    const dispatch: SessionDispatchService = new SessionDispatchService(
      { dispatches: db.getRepository(SessionDispatch), automations: db.getRepository(SessionAutomation) },
      new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now),
      hosts,
      { resolve: async () => ({ ...FLEET_SETTING_DEFAULTS, automationPaused: state.paused }) },
      {
        isConnected: () => state.connected,
        terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: true }) as AgentTerminalAbility,
        sendToHost: (hostId, frame) => {
          frames.push(frame);
          if (frame.type === "dispatch") answers.push(() => answer(dispatch, hostId, frame.dispatch));
          return true;
        },
      },
      { async enqueue(_name, payload) { queued.push((payload as { id: string }).id); } },
      async () => state.serverOn,
      () => clock.now,
    );
    const notified: NotifyRequest[] = [];
    const notices = new PdmuxNotices(async (request) => { notified.push(request); }, () => "https://pdmux.example.test");
    const feed = new PersonalFeed({ now: () => clock.now });
    notices.setFeed(feed);
    const waiting = new NoteWaiting(db.getRepository(SessionNote), db.getRepository(SessionNoteMute), notices, () => clock.now);
    const wake = new NoteWake(
      { notes: db.getRepository(SessionNote), mutes: db.getRepository(SessionNoteMute), dispatches: db.getRepository(SessionDispatch), automations: db.getRepository(SessionAutomation) },
      hosts, dispatch, async (entry) => { audited.push(entry); }, () => clock.now,
    );
    const nudge = new NoteNudge(h.notes, hosts, dispatch, 50);
    dispatch.setNoteLook((row) => (row.via === "note" ? wake.look(row) : nudge.look(row)));
    return { dispatch, waiting, wake, nudge, feed, notified, queued };
  };
  const answer = async (dispatch: SessionDispatchService, hostId: string, sent: Extract<AgentDownstream, { type: "dispatch" }>["dispatch"]): Promise<void> => {
    const ref: NoteSessionRef = { hostId, backend: sent.backend, sessionKey: (sent.backend === "native" ? sent.sessionId : sent.tmuxId) ?? "" };
    const host = await hosts.get(ORG, hostId);
    const session = (host.lastHeartbeat?.sessions ?? []).find((candidate) => sessionKeyOf(candidate, ref.backend) === ref.sessionKey);
    const seen = live.get(sessionSenderKey(ref)) ?? session?.activity?.state ?? "shell";
    if (seen !== "idle") {
      await dispatch.settle(hostId, { commandId: sent.commandId, code: "NOT_READY", message: `The session is ${seen}; a prompt goes only to an AI CLI that is idle`, lines: [] });
      return;
    }
    typed.push({ to: sessionSenderKey(ref), text: sent.text });
    live.set(sessionSenderKey(ref), "busy");
    await dispatch.settle(hostId, { commandId: sent.commandId, code: "ok", message: "", lines: [] });
  };
  const first = process();
  const base = Object.assign(h, first, {
    typed, frames, audited, state, live, process,
    async beat(hostId: string, sessions: MuxSession[], on: CallsProcess = first): Promise<void> {
      await h.report(hostId, sessions);
      const host = await hosts.get(ORG, hostId);
      for (const session of sessions) {
        const backend = session.backend ?? "tmux";
        live.delete(sessionSenderKey({ hostId, backend, sessionKey: sessionKeyOf(session, backend) ?? "" }));
      }
      await h.notes.noteHeartbeat(hostId, sessions);
      await on.waiting.noteHeartbeat(host, sessions);
      await on.wake.noteHeartbeat(host, sessions);
    },
    async drain(on: CallsProcess = first): Promise<void> {
      while (on.queued.length > 0 || answers.length > 0) {
        for (const id of on.queued.splice(0)) await on.dispatch.run({ id });
        for (const reply of answers.splice(0)) await reply();
      }
    },
    wakes: () => db.getRepository(SessionDispatch).find({ where: { via: "note" }, order: { createdAt: "ASC" } }),
    dispatchRows: () => db.getRepository(SessionDispatch).find({ order: { createdAt: "ASC" } }),
  });
  return base;
}

/** Closes what `callsHarness` opened. */
export async function closeCalls(open: CallsHarness[]): Promise<void> {
  for (const h of open.splice(0)) {
    h.dispatch.stop();
    await h.close();
  }
}

export { HOST_A, HOST_B, ORG };
