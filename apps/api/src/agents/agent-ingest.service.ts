import { ProductLogger } from "../logging/product-logger";
import { agentUpstreamSchema, safeParse, type AgentAiCliState, type AgentCredentialState, type AgentLocalRequest, type AgentUpstream, type DispatchResult, type MuxSession, type AgentUsage, type SessionNotice } from "@pdmux/protocol";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { GitIngestService } from "../git/git-ingest.service";
import { viewClock, type HostClock } from "../hosts/host-clock";
import { HostsService } from "../hosts/hosts.service";
import { MetricsService } from "../metrics/metrics.service";
import type { NoteBeatHost } from "../notes/note-waiting";
import type { HostEvents } from "../pdmux/host-events";
import { AgentAckService } from "./agent-ack.service";
import type { AgentCheckService } from "./agent-check.service";
import { AgentExecService } from "./agent-exec.service";
import type { AgentJobsService } from "./agent-jobs.service";
import { AgentFilesService, type FsAnswer } from "./agent-files.service";
import { AgentRegistryService } from "./agent-registry.service";

export type IngestOutcome =
  | { ok: true; type: AgentUpstream["type"]; sampled?: boolean }
  | { ok: false; error: string };

/**
 * Applies one agent frame. Deliberately socket-free so the whole upstream path
 * (validation, persistence, SSE fan-out) is unit-testable without a network.
 *
 * NOTHING HERE THROWS ON BAD INPUT. Every frame arrives from another machine, and
 * a malformed one must cost that frame — not the connection, and not the pass.
 */
/** The part of the session dispatch service the ingest path feeds. */
export interface IngestDispatches {
  settle(hostId: string, result: DispatchResult): Promise<void>;
  /** `clock`: the host's beside the server's, for the times in `sessions`. */
  noteHeartbeat(hostId: string, sessions: MuxSession[], clock: HostClock): Promise<void>;
}

/** The work claims (`claims/claims.service.ts`): a claim ends with its session. */
export interface IngestClaims {
  /** `nativeListed` is the beat's own word: its list holds every native session, none included. `before`: the sessions of the report it replaced. */
  noteHeartbeat(hostId: string, sessions: MuxSession[], nativeListed?: boolean, before?: readonly MuxSession[]): Promise<void>;
}

/** What a waiting note does beside waiting: it calls a person (`notes/note-waiting.ts`), or wakes the session (`notes/note-wake.ts`). */
export interface IngestNoteCalls {
  noteHeartbeat(host: NoteBeatHost, sessions: MuxSession[]): Promise<void>;
}

/** The local requests (`agent-local.service.ts`): every one is answered. */
export interface IngestLocal {
  handle(hostId: string, request: AgentLocalRequest): Promise<unknown>;
}

/** The session and usage detectors (`notifications/session-notices.ts`). */
export interface IngestNotices {
  /** `programNotices` is the beat's `notices` (`SessionNotice`), absent from agents older than the field. `reportedAt` is the beat's own time. */
  noteHeartbeat(host: { id: string; label: string; organizationId: string; reportedAt: number }, sessions: MuxSession[], usage: AgentUsage[], programNotices?: readonly SessionNotice[]): Promise<void>;
}

export class AgentIngestService {
  private readonly logger = new ProductLogger(AgentIngestService.name);

  constructor(
    private readonly hosts: HostsService,
    private readonly metrics: MetricsService,
    private readonly git: GitIngestService,
    private readonly settings: FleetSettingsService,
    private readonly events: HostEvents,
    private readonly registry: AgentRegistryService,
    private readonly ack: AgentAckService,
    private readonly exec: AgentExecService,
    private readonly files: AgentFilesService,
  ) {}

  private dispatches: IngestDispatches | null = null;

  /**
   * Where `dispatchResult` frames and each beat's sessions go. Set once at start-up:
   * the dispatch service depends on the registry this service is built beside.
   */
  setDispatches(dispatches: IngestDispatches): void {
    this.dispatches = dispatches;
  }

  private jobs: Pick<AgentJobsService, "take" | "takeOutput"> | null = null;

  /** Where `jobState` frames go. Set once at start-up. */
  setJobs(jobs: Pick<AgentJobsService, "take" | "takeOutput">): void {
    this.jobs = jobs;
  }

  private credentials: { take(hostId: string, state: AgentCredentialState): Promise<void> } | null = null;

  /** Where `credentialState` frames go. Set once at start-up; the desktop app sets none. */
  setCredentials(credentials: { take(hostId: string, state: AgentCredentialState): Promise<void> }): void {
    this.credentials = credentials;
  }

  private aiClis: { take(hostId: string, state: AgentAiCliState): Promise<void> } | null = null;

  /** Where `aiCliState` frames go. Set once at start-up; the desktop app sets none. */
  setAiClis(aiClis: { take(hostId: string, state: AgentAiCliState): Promise<void> }): void {
    this.aiClis = aiClis;
  }

  private checks: Pick<AgentCheckService, "settle"> | null = null;

  /** Where `sessionCheckResult` frames go. Set once at start-up, beside the dispatches. */
  setChecks(checks: Pick<AgentCheckService, "settle">): void {
    this.checks = checks;
  }

  private claims: IngestClaims | null = null;

  /** Where each beat's sessions go so that the claims of ended sessions end. */
  setClaims(claims: IngestClaims): void {
    this.claims = claims;
  }

  private conversations: IngestClaims | null = null;

  setConversations(conversations: IngestClaims): void {
    this.conversations = conversations;
  }

  private notes: IngestClaims | null = null;

  /** Where each beat's sessions go so that the notes of ended sessions go too (`notes/`). */
  setNotes(notes: IngestClaims): void {
    this.notes = notes;
  }

  private noteCalls: readonly IngestNoteCalls[] = [];

  /** Where each beat's sessions go after the notes heard them, so that a note that waits calls a person or wakes its session. */
  setNoteCalls(calls: readonly IngestNoteCalls[]): void {
    this.noteCalls = calls;
  }

  private local: IngestLocal | null = null;

  /** Where `local` frames go: questions a session asks through its agent. */
  setLocal(local: IngestLocal): void {
    this.local = local;
  }

  private notices: IngestNotices | null = null;

  /** Where each beat's sessions, usage and program notices go to become notifications. */
  setNotices(notices: IngestNotices): void {
    this.notices = notices;
  }

  /** Each host's heartbeat being stored, for a `local` frame that came after it. */
  private readonly storingBeat = new Map<string, Promise<unknown>>();

  /**
   * Handles one frame of a host's socket.
   *
   * ⚠ FRAMES ARE HANDLED AT ONCE, NOT IN TURN, and a local question can depend on the
   * beat before it: an agent told that a session is not in its last heartbeat sends a
   * fresh beat and asks once more. Without the wait in the `local` branch, that second
   * question could read the host's row before the beat is written and fail the same
   * way. The beat is noted here, before anything is awaited, so it is in place by the
   * time the gateway hands over the next frame of the socket.
   */
  handle(hostId: string, raw: unknown, receivedAt = Date.now()): Promise<IngestOutcome> {
    const work = this.ingest(hostId, raw, receivedAt);
    if ((raw as { type?: unknown } | null)?.type === "heartbeat") {
      this.storingBeat.set(hostId, work);
      const forget = (): void => {
        if (this.storingBeat.get(hostId) === work) this.storingBeat.delete(hostId);
      };
      work.then(forget, forget);
    }
    return work;
  }

  /**
   * ⚠ THE SCOPE IS NOT A PARAMETER, ON PURPOSE. It used to be: the gateway read
   * `host.organizationId` at the WebSocket upgrade and handed the same string to
   * every frame for the life of the socket — days, for a healthy agent. Nothing
   * can move a host between organizations today, so that was latent rather than
   * live, but "latent" here means "correct until someone adds an endpoint", and
   * the frame that would then be misfiled is a metric sample, which is quiet.
   * Reading it from the row at the moment it is needed removes the question
   * instead of guarding it. See the heartbeat branch for what it costs (nothing
   * this path was not already paying).
   */
  private async ingest(hostId: string, raw: unknown, receivedAt: number): Promise<IngestOutcome> {
    const parsed = safeParse(agentUpstreamSchema, raw);
    if (!parsed.ok) {
      this.logger.warn(`Invalid agent frame host=${hostId}: ${parsed.error}`);
      return { ok: false, error: parsed.error };
    }
    const frame = parsed.data;
    switch (frame.type) {
      case "hello":
		this.registry.setCommandAbility(hostId, frame.hello.commands);
		this.registry.setCredentialAbility(hostId, frame.hello.credentials ?? null);
		this.registry.setAiCliAbility(hostId, frame.hello.aiClis?.install === true);
		this.registry.setTerminalAbility(hostId, frame.hello.terminal, frame.hello.agentVersion, frame.hello.conversation);
        await this.registry.storeHello(hostId, () => this.hosts.applyHello(hostId, frame.hello));
        this.events.publish({ type: "host.hello", hostId });
        return { ok: true, type: "hello" };

      case "heartbeat": {
        // The one branch that needs the scope — `metricStepSec` decides whether
        // this beat becomes a stored sample — so the row is read here and nowhere
        // else. It is the cheap half of a step that already queries this scope's
        // settings rows: a primary-key lookup next to a `find`, on a path that runs
        // once per heartbeat interval per host.
        //
        // Reading BEFORE the write also makes a beat for a host that no longer
        // exists honest. It used to update zero rows and report success; now it is
        // dropped and said out loud. That window is small (deleting a host closes
        // its socket) but it is exactly the window this frame arrives in.
        const host = await this.hosts.getById(hostId);
        if (!host) {
          this.logger.warn(`Heartbeat for a host that no longer exists host=${hostId}`);
          return { ok: false, error: "unknown host" };
        }
        // What this beat replaces: a session's number that both list can be two sessions' (`ClaimsService.noteHeartbeat`).
        const before = host.lastHeartbeat?.sessions;
        // ⚠ THE TIME THE FRAME ARRIVED, NOT NOW. Frames are handled at once, so a beat
        // whose lookup above was slow could be stamped after a dispatch result that
        // arrived behind it, and a workflow's wait would take that beat's reading,
        // taken before the send, as after it (`workflow-engine.ts`, `waitAgent`).
        await this.hosts.applyHeartbeat(hostId, frame.heartbeat, receivedAt);
        const { metricStepSec } = await this.settings.resolve(host.organizationId);
        const sample = await this.metrics.recordHeartbeat(hostId, frame.heartbeat, metricStepSec);
        // A notice, not the heartbeat: `/fleet/events` only tells authorized
        // browsers which of their hosts changed, and they reload the REST view.
        this.events.publish({ type: "host.heartbeat", hostId });
        // A person typing into a leased session ends that lease's dispatches.
        // Best effort: a failed lease check must not cost the host its heartbeat.
        await this.dispatches?.noteHeartbeat(hostId, frame.heartbeat.sessions ?? [], viewClock({ clockBehindMs: this.hosts.clockBehind(hostId) })).catch((error: unknown) => {
          this.logger.warn(`Check leases failed host=${hostId}: ${String(error)}`);
        });
        // A claim ends with its session; the same rules as the automation above, and best effort too.
        await this.claims?.noteHeartbeat(hostId, frame.heartbeat.sessions ?? [], frame.heartbeat.nativeListed, before).catch((error: unknown) => {
          this.logger.warn(`Check claims failed host=${hostId}: ${String(error)}`);
        });
        // A session's notes go with it; best effort, like the claims.
        await this.conversations?.noteHeartbeat(hostId, frame.heartbeat.sessions, frame.heartbeat.nativeListed).catch(() => {
          this.logger.warn(`Check conversation sessions failed host=${hostId}`);
        });
        await this.notes?.noteHeartbeat(hostId, frame.heartbeat.sessions ?? [], frame.heartbeat.nativeListed, before).catch((error: unknown) => {
          this.logger.warn(`Check notes failed host=${hostId}: ${error instanceof Error ? error.name : "unknown"}`);
        });
        // After the line above: a session that ended has no note waiting any more.
        const beat: NoteBeatHost = { id: host.id, label: host.label, organizationId: host.organizationId, reportedAt: frame.heartbeat.ts, receivedAt };
        for (const calls of this.noteCalls) {
          await calls.noteHeartbeat(beat, frame.heartbeat.sessions ?? []).catch((error: unknown) => {
            this.logger.warn(`Check waiting notes failed host=${hostId}: ${error instanceof Error ? error.name : "unknown"}`);
          });
        }
        // Best effort too: a notification is never worth a heartbeat.
        await this.notices?.noteHeartbeat(beat, frame.heartbeat.sessions ?? [], frame.heartbeat.usage ?? [], frame.heartbeat.notices).catch((error: unknown) => {
          this.logger.warn(`Check session notices failed host=${hostId}: ${String(error)}`);
        });
        return { ok: true, type: "heartbeat", sampled: sample !== null };
      }

      case "repos": {
        const summary = await this.git.ingest(hostId, frame.repos);
        await this.hosts.touch(hostId);
        // Ack right after storing: the agent's ledger is what stops it rebuilding
        // these same patches after its next restart.
        await this.ack.ackRepoPaths(hostId, summary.repoPathsWithNewDetails);
        this.events.publish({ type: "host.repos", hostId });
        return { ok: true, type: "repos" };
      }

      case "terminal":
        // Relayed, never stored: terminal output is a stream, and the browser side
        // that consumes it is wired separately.
        this.registry.emitTerminalFrame(hostId, frame.frame);
        return { ok: true, type: "terminal" };

      case "pong":
        await this.hosts.touch(hostId);
        return { ok: true, type: "pong" };

      case "updateStatus":
        // Progress and outcome share one shape, so the newest frame simply
        // replaces the stored one — the phase says which it is. Every outcome
        // arrives from an agent that is connected (the new binary reports `done`,
        // the restored one reports `rolledBack`), which is why nothing here has to
        // infer failure from a silence.
        await this.hosts.applyUpdateStatus(hostId, frame.update);
        this.events.publish({ type: "host.update", hostId });
        return { ok: true, type: "updateStatus" };

      case "execResult":
        // Nothing is stored: a command's output belongs to the caller that is
        // blocked on it, not to the host's row. The service settles that promise.
        this.exec.settle(frame.result, hostId);
        return { ok: true, type: "execResult" };

      case "execOutput":
        // Kept in memory while a step waits for the command, and only from the host it was sent to. No event is
        // published: the text goes to the run page that asks for it (`workflows/live-step.ts`).
        if (!this.jobs?.takeOutput(hostId, frame.output)) await this.exec.live.take(hostId, frame.output);
        return { ok: true, type: frame.type };

      case "jobState":
        // Nothing is stored here: the step that started the job is (`workflows/agent-run-jobs.ts`).
        await this.jobs?.take(hostId, frame.job);
        return { ok: true, type: frame.type };

      case "credentialState":
        await this.credentials?.take(hostId, frame.state);
        return { ok: true, type: frame.type };

      case "aiCliState":
        await this.aiClis?.take(hostId, frame.state);
        return { ok: true, type: frame.type };

      case "fsDir":
      case "fsFile":
      case "fsChunk":
      case "fsWrote":
      case "fsRemoved":
      case "fsResolved":
        // Nothing is stored, for the reason the service records: a directory is
        // true for an instant, so the answer belongs to the request waiting on it
        // rather than to the host's row. A byte slice is the same — it is one
        // answer to one question a response stream is blocked on.
        this.files.settle(fsAnswerOf(frame), hostId);
        return { ok: true, type: frame.type };

      case "fsTransferResult":
        this.files.settle(frame.result, hostId);
        return { ok: true, type: frame.type };

      case "local":
        // Answered on the connection it came from; a server built without the answering
        // service still answers by name, so the agent never waits out its deadline.
        // After the beat this host sent before the question, while it is still being stored.
        await this.storingBeat.get(hostId)?.then(ignore, ignore);
        if (this.local) {
          await this.local.handle(hostId, frame.local);
        } else {
          this.registry.sendToHost(hostId, {
            type: "localResult",
            result: { requestId: frame.local.requestId, op: frame.local.op, code: "LOCAL_OP_UNSUPPORTED", message: "This server does not answer local requests." },
          });
        }
        return { ok: true, type: frame.type };

      case "dispatchResult":
        // Settled by host as well as id, so one agent cannot close another's dispatch.
        if (this.dispatches) await this.dispatches.settle(hostId, frame.result);
        return { ok: true, type: frame.type };

      case "sessionCheckResult":
        // Nothing is stored here: the verdicts belong to the step waiting on them.
        this.checks?.settle(hostId, frame.result);
        return { ok: true, type: frame.type };

      default:
        return { ok: false, error: "unsupported frame" };
    }
  }
}

/**
 * The payload of a file answer, whatever kind it is.
 *
 * ⚠ EVERY BRANCH IS NAMED, and the union is what makes that safe: adding a sixth
 * answer frame to the contract stops compiling here rather than silently landing
 * in the `default` above, where the request waiting on it would only time out.
 */
function fsAnswerOf(frame: Extract<AgentUpstream, { type: "fsDir" | "fsFile" | "fsChunk" | "fsWrote" | "fsRemoved" | "fsResolved" }>): FsAnswer {
  switch (frame.type) {
    case "fsDir":
      return frame.dir;
    case "fsFile":
      return frame.file;
    case "fsChunk":
      return frame.chunk;
    case "fsWrote":
      return frame.wrote;
    case "fsRemoved":
      return frame.removed;
    case "fsResolved":
      return frame.resolved;
  }
}

function ignore(): void {}
