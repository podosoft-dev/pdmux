import { isPersonalNoticeKind, isPersonalOnlyKind, notifySeverityOf, type NotifySeverity, type PdmuxNotifyEvent, type PersonalNoticeSession, type PersonalOnlyKind } from "@pdmux/core";
import { cutText, wellFormedDeep } from "../common/text-cut";
import { ProductLogger } from "../logging/product-logger";
import { notify, notifyLinkOrigin, type NotifyActionRequest, type NotifyRequest } from "../notify/notify-service";
import type { NoticeObserver, NoticeSubject } from "./notice-subject";
import { fitMessage } from "./notice-cut";
import { NOTICE_COPY, NOTICE_LOCALES, type NoticeCopy, type NoticeLocale, type NoticeText } from "./notice-copy";
import type { PersonalAudience, PersonalFeed } from "./personal-feed";

/** The longest dedupe key the notifier stores (`notify_deliveries.dedupeKey` is varchar(200)). */
export const NOTICE_DEDUPE_MAX = 200;

/** A dedupe key as `emit` sends it, so a lookup in the delivery log asks for what was stored. */
export function noticeDedupeKey(key: string): string {
  return cutText(key, NOTICE_DEDUPE_MAX).text;
}

/** PodoKit's notifier keeps titles and messages to these lengths. */
const TITLE_MAX = 250;
const MESSAGE_MAX = 4000;

/** How a notice reaches PodoKit's notifier; `notify` outside tests. */
export type NoticeSender = (request: NotifyRequest) => Promise<unknown>;

/** A button, with its label in every language pdmux has (`noticeLabels`). */
export type NoticeAction = NotifyActionRequest & { labels: Record<NoticeLocale, string> };

/** Who a notice is for in the personal feed (`PersonalFeed`): the scope's members, about this host and session. */
export interface PersonalTarget {
  organizationId: string;
  hostId: string | null;
  hostName: string | null;
  session: PersonalNoticeSession | null;
  /** The item's own id (a UUID), for a sender that may take it back (`withdraw`); the feed makes one otherwise. */
  id?: string;
  /** `session.notification` only: how the program raised it. */
  source?: string;
  /** An approval: who may read it in the feed (`PersonalAudience`). */
  audience?: PersonalAudience;
}

export interface PdmuxNotice {
  /** An operator event, or a personal-only kind that never reaches the notifier. */
  event: PdmuxNotifyEvent | PersonalOnlyKind;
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
  /** Set for the personal kinds (`PERSONAL_NOTICE_KINDS`): the item goes to the feed too. */
  personal?: PersonalTarget;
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
  private feed: PersonalFeed | null = null;

  /**
   * `send` is null where there is no operator notifier (the desktop runtime): notices then
   * reach only the personal feed and the observers.
   */
  constructor(
    private readonly send: NoticeSender | null = notify,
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

  /** Where the personal kinds go as well; set once at start-up, on both runtimes. */
  setFeed(feed: PersonalFeed): void {
    this.feed = feed;
  }

  async emit(notice: PdmuxNotice): Promise<void> {
    this.toFeed(notice);
    // ⚠ PERSONAL ONLY: a saved operator rule such as `session.*` must not start hearing these.
    const event = notice.event;
    if (isPersonalOnlyKind(event)) return;
    if (notice.subject) this.tell({ ...notice, event }, notice.subject);
    if (!this.send) return;
    const link = notice.link ?? "open";
    const words = (locale: NoticeLocale, text: NoticeText) => ({
      title: cutText(text.title, TITLE_MAX).text,
      message: fitMessage(text.message, MESSAGE_MAX, NOTICE_COPY[locale], Boolean(notice.path)),
      ...(notice.path ? { urlTitle: NOTICE_COPY[locale].link[link] } : {}),
    });
    const request: NotifyRequest = {
      event,
      severity: notice.severity ?? notifySeverityOf(event),
      ...words("en", notice),
      localized: Object.fromEntries(NOTICE_LOCALES.map((locale) => [locale, words(locale, notice.localized[locale])])),
      ...(notice.path ? { url: `${this.origin()}${notice.path}` } : {}),
      ...(notice.dedupeKey ? { dedupeKey: noticeDedupeKey(notice.dedupeKey) } : {}),
      ...(notice.actions?.length ? { actions: wellFormedDeep(notice.actions) } : {}),
      ...(notice.actionTtlSeconds ? { actionTtlSeconds: notice.actionTtlSeconds } : {}),
    };
    try {
      await this.send(request);
    } catch (error: unknown) {
      this.logger.warn(`Send notification failed event=${notice.event}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Takes a personal notice back by the `id` it was sent with: what it was about is over. The feed and the clients
   * that show it only; what went to a chat target stays there.
   */
  withdraw(organizationId: string, id: string): void {
    this.feed?.withdraw(organizationId, id);
  }

  private toFeed(notice: PdmuxNotice): void {
    if (!this.feed || !notice.personal || !isPersonalNoticeKind(notice.event)) return;
    const { organizationId, ...target } = notice.personal;
    const text = (locale: NoticeLocale) => ({ title: cutText(notice.localized[locale].title, TITLE_MAX).text, body: notice.localized[locale].message });
    try {
      this.feed.add(organizationId, {
        kind: notice.event,
        ...target,
        url: notice.path ?? "/terminals",
        text: { en: text("en"), ko: text("ko") },
      });
    } catch (error: unknown) {
      this.logger.warn(`Add personal notice failed event=${notice.event}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Each observer, on its own: one that throws neither stops the others nor the notification. */
  private tell(notice: PdmuxNotice & { event: PdmuxNotifyEvent }, subject: NoticeSubject): void {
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
