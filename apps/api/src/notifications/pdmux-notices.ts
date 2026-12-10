import { notifySeverityOf, type NotifySeverity, type PdmuxNotifyEvent } from "@pdmux/core";
import { ProductLogger } from "../logging/product-logger";
import { notify, notifyLinkOrigin, type NotifyActionRequest, type NotifyRequest } from "../notify/notify-service";

/** The longest dedupe key the notifier stores (`notify_deliveries.dedupeKey` is varchar(200)). */
export const NOTICE_DEDUPE_MAX = 200;

/** A dedupe key as `emit` sends it, so a lookup in the delivery log asks for what was stored. */
export function noticeDedupeKey(key: string): string {
  return key.slice(0, NOTICE_DEDUPE_MAX);
}

/** How a notice reaches PodoKit's notifier; `notify` outside tests. */
export type NoticeSender = (request: NotifyRequest) => Promise<unknown>;

export interface PdmuxNotice {
  event: PdmuxNotifyEvent;
  /** The event's own severity unless the sender has a reason to say otherwise. */
  severity?: NotifySeverity;
  title: string;
  /**
   * ⚠ NAMES AND STATES ONLY. A notification leaves this server for a chat service or a
   * phone's lock screen, so it never carries what a terminal printed, a command's output,
   * a webhook's body or anything read from a credential. It says what happened and
   * links to the page that shows the rest to somebody signed in.
   */
  message: string;
  /** A path on this server's web app, such as `/workflows/runs/<id>`. */
  path?: string;
  linkTitle?: string;
  /** With a rule's throttle, at most one delivery per target and key in that window. */
  dedupeKey?: string;
  actions?: NotifyActionRequest[];
  actionTtlSeconds?: number;
}

/**
 * pdmux's side of the notifier: every event goes through here, so the event names,
 * the link origin and the failure policy are in one place.
 *
 * ⚠ A NOTICE NEVER FAILS ITS CALLER. It is sent from a heartbeat, a sweep or a workflow
 * transition, and none of those may stop because a chat service is down or the
 * notifier is not configured in this process; the notifier keeps its own delivery log
 * and retries, so here a failure is only logged.
 */
export class PdmuxNotices {
  private readonly logger = new ProductLogger(PdmuxNotices.name);

  constructor(
    private readonly send: NoticeSender = notify,
    private readonly origin: () => string = () => notifyLinkOrigin(),
  ) {}

  async emit(notice: PdmuxNotice): Promise<void> {
    const request: NotifyRequest = {
      event: notice.event,
      severity: notice.severity ?? notifySeverityOf(notice.event),
      title: notice.title,
      message: notice.message,
      ...(notice.path ? { url: `${this.origin()}${notice.path}`, urlTitle: notice.linkTitle ?? "Open in pdmux" } : {}),
      ...(notice.dedupeKey ? { dedupeKey: noticeDedupeKey(notice.dedupeKey) } : {}),
      ...(notice.actions?.length ? { actions: notice.actions } : {}),
      ...(notice.actionTtlSeconds ? { actionTtlSeconds: notice.actionTtlSeconds } : {}),
    };
    try {
      await this.send(request);
    } catch (error: unknown) {
      this.logger.warn(`Send notification failed event=${notice.event}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** A whole number from the environment within [min, max], or the fallback. */
export function envInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}
