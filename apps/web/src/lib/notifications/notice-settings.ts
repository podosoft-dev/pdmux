/**
 * Which personal notices this device shows (docs/NOTIFICATIONS.md): one switch for the device,
 * one per kind, and the terminal bell, kept in this browser's local storage under the account.
 *
 * ⚠ PER DEVICE, NOT PER ACCOUNT. A person wants their laptop to call them and their office
 * browser tab to stay quiet; an account setting would make the two the same.
 */
import type { PersonalNoticeKind } from "@pdmux/core";

export const NOTICE_SETTING_KINDS = ["waiting", "finished", "note", "approval", "program"] as const;
export type NoticeSettingKind = (typeof NOTICE_SETTING_KINDS)[number];

export interface NoticeSettings {
  /** Notifications on this device at all. */
  enabled: boolean;
  kinds: Record<NoticeSettingKind, boolean>;
  /** Program-raised notices whose source is the terminal bell; shells ring it often, so off by default. */
  bell: boolean;
}

const KIND_OF: Record<PersonalNoticeKind, NoticeSettingKind> = {
  "session.waiting": "waiting",
  "session.finished": "finished",
  "note.waiting": "note",
  "workflow.approval.requested": "approval",
  "session.notification": "program",
};

/** The settings row a feed kind belongs to. */
export function settingKind(kind: PersonalNoticeKind): NoticeSettingKind {
  return KIND_OF[kind];
}

/**
 * The desktop app notifies from the start: it is installed to be a place that calls its person.
 * A browser stays quiet until the person turns it on, because turning it on is what may ask
 * the browser for permission, and that prompt must come from their click.
 */
export function defaultNoticeSettings(desktop: boolean): NoticeSettings {
  return { enabled: desktop, kinds: { waiting: true, finished: true, note: true, approval: true, program: true }, bell: false };
}

export function noticeSettingsKey(userId: string): string {
  return `pdmux.notifications.${userId}`;
}

/** The saved settings, each field checked; a missing or broken one is the default. */
export function parseNoticeSettings(raw: string | null, desktop: boolean): NoticeSettings {
  const fallback = defaultNoticeSettings(desktop);
  if (!raw) return fallback;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (typeof value !== "object" || value === null) return fallback;
  const record = value as Record<string, unknown>;
  const kinds = typeof record.kinds === "object" && record.kinds !== null ? (record.kinds as Record<string, unknown>) : {};
  return {
    enabled: typeof record.enabled === "boolean" ? record.enabled : fallback.enabled,
    kinds: Object.fromEntries(
      NOTICE_SETTING_KINDS.map((kind) => [kind, typeof kinds[kind] === "boolean" ? kinds[kind] : fallback.kinds[kind]]),
    ) as Record<NoticeSettingKind, boolean>,
    bell: typeof record.bell === "boolean" ? record.bell : fallback.bell,
  };
}
