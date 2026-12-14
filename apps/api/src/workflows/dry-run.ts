/**
 * A dry run's way out: what a step would write to a service outside pdmux is recorded where it
 * leaves and not sent (`docs/WORKFLOWS.md` §dry runs). The engine builds these for a dry run in
 * `WorkflowEngine.outward`, the one place a step reaches a connection or the notifier.
 *
 * ⚠ IT PROTECTS THE SERVICES PDMUX WRITES TO, NOT THE HOST. Sessions are still leased and typed
 * into, coding CLIs still run and `host.exec` still runs: none of those leaves through here.
 */
import { cutText } from "@pdmux/core";

import type { EgressSender } from "../http-connections/http-egress";
import type { IssueTrackerClient } from "../issue-trackers";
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
  | { kind: "issue"; key: string; addLabels: string[]; removeLabels: string[]; status: string | null; comment: string | null; truncated?: true }
  | { kind: "notify"; title: string; message: string; level: string; truncated?: true };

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
    find: (query) => client.find(query),
    // Reading an issue in full changes nothing on the tracker, so a dry run reads it as a real run does.
    get: (key, read) => client.get(key, read),
    // The issues a find looks through before it picks one are read the same way.
    candidates: (query, options) => client.candidates(query, options),
    update: async (key, change) => {
      const comment = change.comment ? cut(change.comment, options.textMax) : null;
      return refuse(options, {
        kind: "issue",
        key: cutText(key, options.textMax),
        addLabels: [...change.addLabels],
        removeLabels: [...change.removeLabels],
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
