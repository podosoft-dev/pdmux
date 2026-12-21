/**
 * A dry run's way out: what a step would write to a service outside pdmux is recorded where it
 * leaves and not sent (`docs/WORKFLOWS.md` §dry runs). The engine builds these for a dry run in
 * `WorkflowEngine.outward`, the one place a step reaches a connection or the notifier.
 *
 * ⚠ IT PROTECTS THE SERVICES PDMUX WRITES TO, THE FILES PDMUX ITSELF WOULD WRITE TO A HOST
 * (`issue.get` with `save`) AND THE WORK CLAIMS OTHERS SEE AND ARE TOLD OF (`claim.set`,
 * `claim.release`). It does not stop what runs on the host: sessions are still leased and typed
 * into, coding CLIs still run and `host.exec` still runs, and none of those leaves through here.
 */
import { claimRepoProblem, cutText } from "@pdmux/core";

import { claimValue, type ClaimsService } from "../claims/claims.service";
import { AppException } from "../common/app-exception";
import type { EgressSender } from "../http-connections/http-egress";
import type { IssueTrackerClient } from "../issue-trackers";
import type { FileWriter } from "../issue-trackers/issue-save-write";
import type { WorkflowNotifier } from "./workflow-engine";

/** The methods a dry run still sends: they read and change nothing on the other side. */
export const DRY_RUN_SENT_METHODS: readonly string[] = ["GET", "HEAD"];

/**
 * What a step would have sent, as its step's output keeps it (`wouldSend`). Rendered, cut to the
 * text a real answer keeps and on whole characters; never a header (a connection's headers hold
 * its credential), never the connection's address, never a query string, which a real request's
 * output does not keep either.
 */
export type WouldSend =
  | { kind: "http"; method: string; path: string; body?: string; truncated?: true }
  | { kind: "issue"; key: string; addLabels: string[]; removeLabels: string[]; assignee: string | null; status: string | null; comment: string | null; truncated?: true }
  | { kind: "notify"; title: string; message: string; level: string; truncated?: true }
  /** Files a save would have written to a host: paths relative to the folder, sizes in bytes, and what it would have left out. */
  | { kind: "save"; host: string; folder: string; files: Array<{ path: string; size: number | null }>; skipped: Array<{ name: string; reason: string }> }
  /** A claim a set would have made, as it would have been stored. */
  | { kind: "claim"; action: "set"; repo: string; issue: string | null; branch: string | null; paths: string[]; stage: string }
  /** A release of the run's claims, on one repository or (null) all of them. */
  | { kind: "claim"; action: "release"; repo: string | null }
  /** The tags a run would have put beside its chip on the session it holds. */
  | { kind: "tags"; tags: string[] }
  | AgentRunNotSent;

/** A run of Claude that was not started. ⚠ OF THE PROMPT ONLY ITS LENGTH: it may carry what an earlier step read out of a vault. */
export interface AgentRunNotSent {
  kind: "agent-run";
  host: string;
  command: string;
  cwd: string | null;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  timeLimitMinutes: number;
  promptLength: number;
  /** The step whose conversation it would have gone on in; its folder is that step's. */
  resume?: string;
}

/**
 * A write that a dry run did not send. A step that knows it ends as a success that says so
 * (`sent: false`); a step that does not know it fails, and still nothing was sent.
 */
export class NotSent extends Error {
  constructor(readonly wouldSend: WouldSend) {
    super("Not sent: this is a dry run");
  }
}

export interface DryRunOptions {
  /** The most characters of one text kept, as a request's answer keeps. */
  textMax: number;
  /** Told of each write held back, before it is refused: the engine audits it, without bodies. */
  told(wouldSend: WouldSend): void;
}

function cut(value: string, max: number): { text: string; truncated: boolean } {
  let count = 0;
  for (const _ of value) if (++count > max) return { text: cutText(value, max), truncated: true };
  return { text: cutText(value, max), truncated: false };
}

function refuse(options: DryRunOptions, wouldSend: WouldSend): never {
  options.told(wouldSend);
  throw new NotSent(wouldSend);
}

/** Sends what reads (`DRY_RUN_SENT_METHODS`) and holds back everything else. */
export function drySender(send: EgressSender, options: DryRunOptions): EgressSender {
  return async (request) => {
    const method = request.method.toUpperCase();
    if (DRY_RUN_SENT_METHODS.includes(method)) return send(request);
    const body = request.body === undefined ? null : cut(request.body, options.textMax);
    return refuse(options, {
      kind: "http",
      method,
      path: request.url.pathname,
      ...(body ? { body: body.text } : {}),
      ...(body?.truncated ? { truncated: true as const } : {}),
    });
  };
}

/**
 * Finds as the tracker answers and holds back every change.
 *
 * ⚠ THE CHANGE STOPS HERE, NOT AT THE SENDER: Jira's search is a POST that reads, and a GitHub
 * change is several calls whose answers the next one needs. A method added to
 * `IssueTrackerClient` must be added here too (TypeScript refuses this object until it is), and
 * whoever adds it decides whether a dry run sends it.
 */
export function dryTracker(client: IssueTrackerClient, options: DryRunOptions): IssueTrackerClient {
  return {
    find: (query, bounded) => client.find(query, bounded),
    recent: (query, window) => client.recent(query, window),
    // Reading an issue in full changes nothing on the tracker, so a dry run reads it as a real run does.
    get: (key, read) => client.get(key, read),
    // Whose credentials they are, and who commented last, are reads too.
    account: () => client.account(),
    ...(client.stageOf ? { stageOf: client.stageOf.bind(client) } : {}),
    lastComment: (issue, reads) => client.lastComment(issue, reads),
    replies: client.replies,
    // The issues a find looks through before it picks one are read the same way.
    candidates: (query, options) => client.candidates(query, options),
    update: async (key, change) => {
      const comment = change.comment ? cut(change.comment, options.textMax) : null;
      return refuse(options, {
        kind: "issue",
        key: cutText(key, options.textMax),
        addLabels: [...change.addLabels],
        removeLabels: [...change.removeLabels],
        // As the step names it: `@me` is the account the change would have gone as, not looked up.
        assignee: change.assignee ?? null,
        status: change.status,
        comment: comment ? comment.text : null,
        ...(comment?.truncated ? { truncated: true as const } : {}),
      });
    },
  };
}

/** Holds back every notification a `notify` step sends. */
export function dryNotifier(options: DryRunOptions): WorkflowNotifier {
  return {
    notify: async (notice) => {
      const title = cut(notice.title, options.textMax);
      const message = cut(notice.message, options.textMax);
      return refuse(options, {
        kind: "notify",
        title: title.text,
        message: message.text,
        level: notice.level,
        ...(title.truncated || message.truncated ? { truncated: true as const } : {}),
      });
    },
  };
}

/**
 * Holds back the files a save would write to a host. The issue and its files were read for real (a dry run reads), so the
 * step knows the names and the sizes; it says them and writes nothing.
 */
export function dryFileWriter(options: DryRunOptions): FileWriter {
  return async ({ host, folder, files, skipped }) =>
    refuse(options, {
      kind: "save",
      host,
      folder,
      files: files.map((file) => ({ path: file.path, size: file.size === undefined ? file.data.length : file.size })),
      skipped: skipped.map((item) => ({ name: item.name, reason: item.reason })),
    });
}

/** The claims a run's steps reach: what `WorkflowEngine` needs of `ClaimsService`. */
export type RunClaims = Pick<ClaimsService, "setForRun" | "check" | "current" | "releaseForRun">;

/**
 * Compares claims as the service answers and holds back every set and release: a dry run leaves no claim row and
 * so tells nobody of an overlap (`claim.overlap`). A set is checked as a real one is (the lease, then the input) and
 * refused with what it would have stored; a release with the repository it names.
 */
export function dryClaims(claims: RunClaims, options: DryRunOptions): RunClaims {
  return {
    check: (organizationId, input) => claims.check(organizationId, input),
    current: (organizationId, ref) => claims.current(organizationId, ref),
    setForRun: async (_organizationId, _ref, input, leaseSlotId) => {
      if (leaseSlotId === null) throw new AppException("CLAIM_NO_LEASE", "The run no longer holds this session, so it cannot claim work for it.", 409);
      const value = claimValue(input);
      return refuse(options, { kind: "claim", action: "set", repo: value.repo, issue: value.issue, branch: value.branch, paths: value.paths, stage: value.stage });
    },
    releaseForRun: async (_organizationId, _ref, _leaseSlotId, repo) => {
      if (repo !== undefined) {
        const problem = claimRepoProblem(repo);
        if (problem) throw new AppException(problem.code, problem.message, 400);
      }
      return refuse(options, { kind: "claim", action: "release", repo: repo?.trim() ?? null });
    },
  };
}

/** What a tag step needs of the session dispatch: sets the tags a run shows on its session. */
export interface RunTags {
  set(organizationId: string, leaseId: string, runId: string, tags: readonly string[]): Promise<boolean>;
}

/**
 * Holds back every set: the tags are shown on a real session to everyone who sees it, which a dry run tells
 * nobody. The hold itself is real, so its chip shows (marked as a dry run); only the tags are refused, with what
 * they would have been. ⚠ THE TEXT IS FOREIGN: it goes into the step's output only, never an audit entry.
 */
export function dryTags(options: DryRunOptions): RunTags {
  return {
    set: async (_organizationId, _leaseId, _runId, tags) => refuse(options, { kind: "tags", tags: [...tags] }),
  };
}

/** Starts nothing. */
export async function dryJob(options: DryRunOptions, wouldSend: AgentRunNotSent): Promise<never> {
  return refuse(options, wouldSend);
}
