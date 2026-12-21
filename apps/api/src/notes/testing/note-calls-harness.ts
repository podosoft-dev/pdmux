import type { AgentDownstream, AgentTerminalAbility, MuxActivity, MuxSession } from "@pdmux/protocol";

import type { IngestNoteCalls } from "../../agents/agent-ingest.service";
import type { AuditEntry } from "../../audit/audit-events";
import { AutomationSlot } from "../../automation/automation-slot.entity";
import { AutomationSlots } from "../../automation/automation-slots";
import { SessionAutomationChoice } from "../../automation/session-automation-choice.entity";
import { SessionAutomation } from "../../automation/session-automation.entity";
import { SessionDispatch } from "../../automation/session-dispatch.entity";
import { SessionDispatchService, sessionKeyOf, type DispatchCaller, type DispatchTarget } from "../../automation/session-dispatch.service";
import type { SwitchCaller } from "../../automation/session-switches";
import { HOST_A, HOST_B, ORG } from "../../claims/testing/claims-harness";
import { AppException } from "../../common/app-exception";
import { FleetSetting } from "../../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../../fleet/fleet-settings.service";
import { Host } from "../../hosts/host.entity";
import { PdmuxNotices } from "../../notifications/pdmux-notices";
import { PersonalFeed } from "../../notifications/personal-feed";
import type { NotifyRequest } from "../../notify/notify-service";
import { connectNoteCalls } from "../note-calls";
import type { NoteNudge } from "../note-nudge";
import { sessionSenderKey, type NoteSessionRef } from "../note-session";
import type { NoteWaiting } from "../note-waiting";
import type { NoteWake } from "../note-wake";
import { SessionNote, SessionNoteMute } from "../session-note.entity";
import type { NoteSender } from "../session-notes.service";
import { wakeDefaultSince } from "../wake-default";
import { notesHarness, type NotesHarness } from "./notes-harness";

export const person: DispatchCaller & SwitchCaller = { id: "u-member", name: "Pat", via: "web", by: "person" };

/** Another session of the organization, as `SessionNotesService.sessionSender` names it. */
export const writer = (name: string, hostId = HOST_B, key = "$9"): NoteSender => ({ kind: "session", key: sessionSenderKey({ hostId, backend: "tmux", sessionKey: key }), name: `${name} (build-02)`, sessionName: name });

/** One API process's part of it: what lives in memory, and a restart loses. */
export interface CallsProcess {
  dispatch: SessionDispatchService;
  waiting: NoteWaiting;
  wake: NoteWake;
  nudge: NoteNudge;
  /** What a beat is handed on to, as the ingest keeps it. */
  calls: IngestNoteCalls[];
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
  /**
   * `takesInput`: the host's own `"dispatch"` setting. `serverSince`: when the server's own switch was turned on.
   * `hostBehindMs`: how far the hosts' clocks are behind the server's; what a beat says is then theirs.
   */
  state: { serverOn: boolean; serverSince: number; paused: boolean; connected: boolean; takesInput: boolean; hostBehindMs: number };
  /** The organizations' settings as stored, the two defaults of a session's switches among them. */
  settings: FleetSettingsService;
  /** What the agent sees when it looks, if that is not what it last reported: the report is seconds old. */
  live: Map<string, string>;
  /** When tmux made the session that has the number by now, if that is not the one the host last reported. */
  made: Map<string, number>;
  /** Another API process over the same database, or this one after a restart. */
  process(): CallsProcess;
  /** A host's report, in the order the ingest hands it on. */
  beat(hostId: string, sessions: MuxSession[], on?: CallsProcess): Promise<void>;
  /** Runs what the queue holds, and lets the agent answer. */
  drain(on?: CallsProcess): Promise<void>;
  /** The agent's answers to what it was sent so far never come. */
  lost(): void;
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
 * (`agent/internal/agent/dispatch.go`, `readyForPrompt`), and the CLI is busy from then on. One that says when tmux made its
 * sessions types only into the session it was asked for.
 */
export async function callsHarness(retentionDays = 30): Promise<CallsHarness> {
  const h = await notesHarness(retentionDays);
  const { db, clock } = h;
  const typed: { to: string; text: string }[] = [];
  const frames: AgentDownstream[] = [];
  const audited: AuditEntry[] = [];
  const state = { serverOn: true, serverSince: 0, paused: false, connected: true, takesInput: true, hostBehindMs: 0 };
  const settings = new FleetSettingsService(db.getRepository(FleetSetting), () => clock.now);
  const received = new Map<string, number>();
  const live = new Map<string, string>();
  const made = new Map<string, number>();
  const hosts = {
    async get(organizationId: string, id: string): Promise<Host> {
      const host = await db.getRepository(Host).findOne({ where: { id, organizationId } });
      if (!host) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      return host;
    },
    heartbeatReceivedAt: (id: string): number | null => received.get(id) ?? null,
  };
  const answers: (() => Promise<void>)[] = [];
  const process = (): CallsProcess => {
    const queued: string[] = [];
    const dispatch: SessionDispatchService = new SessionDispatchService(
      { dispatches: db.getRepository(SessionDispatch), choices: db.getRepository(SessionAutomationChoice), automations: db.getRepository(SessionAutomation) },
      new AutomationSlots(db, db.getRepository(AutomationSlot), () => clock.now),
      hosts,
      {
        resolve: async (organizationId) => {
          const stored = await settings.resolve(organizationId);
          return { ...stored, automationPaused: stored.automationPaused || state.paused };
        },
      },
      {
        isConnected: () => state.connected,
        isReady: () => state.connected,
        terminalAbility: () => ({ nativeSessions: true, screenProtocol: 1, dispatch: state.takesInput }) as AgentTerminalAbility,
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
    const calls: IngestNoteCalls[] = [];
    const { nudge, waiting, wake } = connectNoteCalls({
      notes: h.notes, hosts, dispatches: dispatch, notices, now: () => clock.now, waitMs: 50,
      ingest: { setNoteCalls: (given) => { calls.splice(0, calls.length, ...given); } },
      audit: async (entry) => { audited.push(entry); },
      defaultSince: wakeDefaultSince(settings, async () => (state.serverOn ? state.serverSince : null)),
      repos: { notes: db.getRepository(SessionNote), mutes: db.getRepository(SessionNoteMute), dispatches: db.getRepository(SessionDispatch) },
    });
    return { dispatch, waiting, wake, nudge, calls, feed, notified, queued };
  };
  const answer = async (dispatch: SessionDispatchService, hostId: string, sent: Extract<AgentDownstream, { type: "dispatch" }>["dispatch"]): Promise<void> => {
    const ref: NoteSessionRef = { hostId, backend: sent.backend, sessionKey: (sent.backend === "native" ? sent.sessionId : sent.tmuxId) ?? "" };
    const host = await db.getRepository(Host).findOneByOrFail({ id: hostId });
    const session = (host.lastHeartbeat?.sessions ?? []).find((candidate) => sessionKeyOf(candidate, ref.backend) === ref.sessionKey);
    const createdAt = made.get(sessionSenderKey(ref)) ?? session?.createdAt;
    if (createdAt !== undefined && sent.sessionCreatedAt !== undefined && createdAt !== sent.sessionCreatedAt) {
      await dispatch.settle(hostId, { commandId: sent.commandId, code: "SESSION_MAY_BE_ANOTHER", message: "Another session has this number now", lines: [] });
      return;
    }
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
    typed, frames, audited, state, settings, live, made, process,
    async beat(hostId: string, sessions: MuxSession[], on: CallsProcess = first): Promise<void> {
      await h.report(hostId, sessions);
      const reportedAt = Math.floor((clock.now - state.hostBehindMs) / 1000);
      await db.getRepository(Host).update({ id: hostId }, { lastHeartbeat: { ts: reportedAt, sessions } as never, lastSeenAt: new Date(clock.now) });
      received.set(hostId, clock.now);
      const { id, label, organizationId } = await db.getRepository(Host).findOneByOrFail({ id: hostId });
      for (const session of sessions) {
        const backend = session.backend ?? "tmux";
        const key = sessionSenderKey({ hostId, backend, sessionKey: sessionKeyOf(session, backend) ?? "" });
        live.delete(key);
        made.delete(key);
      }
      await on.dispatch.noteHeartbeat(hostId, sessions);
      await h.notes.noteHeartbeat(hostId, sessions);
      for (const calls of on.calls) await calls.noteHeartbeat({ id, label, organizationId, reportedAt, receivedAt: clock.now }, sessions);
    },
    async drain(on: CallsProcess = first): Promise<void> {
      while (on.queued.length > 0 || answers.length > 0) {
        for (const id of on.queued.splice(0)) await on.dispatch.run({ id });
        for (const reply of answers.splice(0)) await reply();
      }
    },
    lost: () => void answers.splice(0),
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

/** An organization where sessions nobody decided for take nothing, as every one did until these defaults were there. */
export async function closedByDefault(h: CallsHarness, organizationId = ORG): Promise<void> {
  await h.settings.update(organizationId, { automatedInputDefault: false, wakeOnNotesDefault: false });
}
