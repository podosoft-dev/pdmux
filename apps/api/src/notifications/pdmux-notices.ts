import { notifySeverityOf, type NotifySeverity, type PdmuxNotifyEvent } from "@pdmux/core";
import { ProductLogger } from "../logging/product-logger";
import { notify, notifyLinkOrigin, type NotifyActionRequest, type NotifyRequest } from "../notify/notify-service";
import type { NoticeObserver, NoticeSubject } from "./notice-subject";
import { NOTICE_COPY, NOTICE_LOCALES, type NoticeCopy, type NoticeLocale, type NoticeText } from "./notice-copy";

/** The longest dedupe key the notifier stores (`notify_deliveries.dedupeKey` is varchar(200)). */
export const NOTICE_DEDUPE_MAX = 200;

/** A dedupe key as `emit` sends it, so a lookup in the delivery log asks for what was stored. */
export function noticeDedupeKey(key: string): string {
  return key.slice(0, NOTICE_DEDUPE_MAX);
}

/** PodoKit's notifier keeps titles to this length. */
const TITLE_MAX = 250;

/** How a notice reaches PodoKit's notifier; `notify` outside tests. */
export type NoticeSender = (request: NotifyRequest) => Promise<unknown>;

/** A button, with its label in every language pdmux has (`noticeLabels`). */
export type NoticeAction = NotifyActionRequest & { labels: Record<NoticeLocale, string> };

export interface PdmuxNotice {
  event: PdmuxNotifyEvent;
  /** The event's own severity unless the sender has a reason to say otherwise. */
  severity?: NotifySeverity;
  /** English, the text a target gets when it has no language pdmux has words for. */
  title: string;
  /**
   * ⚠ NAMES AND STATES ONLY. A notification leaves this server for a chat service or a
   * phone's lock screen, so it never carries what a terminal printed, a command's output,
   * a webhook's body or anything read from a credential. It says what happened and
   * links to the page that shows the rest to somebody signed in.
   */
  message: string;
  /** The same notice in every language (`noticeText` builds all three fields). */
  localized: Record<NoticeLocale, NoticeText>;
  /** A path on this server's web app, such as `/workflows/runs/<id>`. */
  path?: string;
  /** Which words the link has (`link.*` in the notice copy). */
  link?: keyof NoticeCopy["link"];
  /** With a rule's throttle, at most one delivery per target and key in that window. */
  dedupeKey?: string;
  actions?: NoticeAction[];
  actionTtlSeconds?: number;
  /** What the event is about, for the observers (`observe`); never part of the notification. */
  subject?: NoticeSubject;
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
  private readonly observers = new Set<NoticeObserver>();

  constructor(
    private readonly send: NoticeSender = notify,
    private readonly origin: () => string = () => notifyLinkOrigin(),
  ) {}

  /**
   * Hears every notice that says what it is about, whether or not any notification rule
   * sends it anywhere: a workflow that starts on `session.waiting` must not depend on
   * somebody also having a chat target for it. Returns the way to stop.
   */
  observe(observer: NoticeObserver): () => void {
    this.observers.add(observer);
    return () => this.observers.delete(observer);
  }

  async emit(notice: PdmuxNotice): Promise<void> {
    if (notice.subject) this.tell(notice, notice.subject);
    const link = notice.link ?? "open";
    const words = (locale: NoticeLocale, text: NoticeText) => ({
      title: text.title.slice(0, TITLE_MAX),
      message: text.message,
      ...(notice.path ? { urlTitle: NOTICE_COPY[locale].link[link] } : {}),
    });
    const request: NotifyRequest = {
      event: notice.event,
      severity: notice.severity ?? notifySeverityOf(notice.event),
      ...words("en", notice),
      localized: Object.fromEntries(NOTICE_LOCALES.map((locale) => [locale, words(locale, notice.localized[locale])])),
      ...(notice.path ? { url: `${this.origin()}${notice.path}` } : {}),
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

  /** Each observer, on its own: one that throws neither stops the others nor the notification. */
  private tell(notice: PdmuxNotice, subject: NoticeSubject): void {
    const observed = { event: notice.event, severity: notice.severity ?? notifySeverityOf(notice.event), dedupeKey: notice.dedupeKey ? noticeDedupeKey(notice.dedupeKey) : null, subject };
    for (const observer of this.observers) {
      try {
        observer(observed);
      } catch (error: unknown) {
        this.logger.warn(`Observe notification failed event=${notice.event}: ${error instanceof Error ? error.message : String(error)}`);
      }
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
