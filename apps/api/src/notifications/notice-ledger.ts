import type { SQL } from "bun";
import { noticeDedupeKey } from "./pdmux-notices";

/**
 * Whether a notice with this dedupe key already reached the notifier, from this process
 * or an earlier one. SessionNotices asks before it reports a usage window it has not
 * seen, so a restart (every deploy) does not report each window that is still over the
 * line a second time.
 */
export interface NoticeLedger {
  recorded(dedupeKey: string): Promise<boolean>;
}

/**
 * Reads PodoKit's delivery log. The notifier has no public "was this key delivered"
 * helper (its throttle check is private and per target), so this is one read-only query
 * over the table its managed migration `InitNotifyTargets1792200000000` creates:
 *
 * - `notify_deliveries."dedupeKey"`, varchar(200): the key as PdmuxNotices sent it,
 *   hence `noticeDedupeKey` here too.
 * - One row per target the notice matched, whatever its `status`: a queued or failed row
 *   is the notifier's to retry, not ours to send again. No row means no rule took it,
 *   so nothing was sent and asking again costs nothing.
 *
 * The notifier sweeps rows after `DELIVERY_RETENTION_DAYS`, so a window that has stayed
 * over the line longer than that is reported again after a restart. The query does not
 * use the dedupe index, which leads with `targetId`; it runs once per window a process
 * first sees over the line, against a log the sweep keeps short.
 *
 * `notice-ledger.spec.ts` runs that migration and a real NotifyService, so a renamed
 * column or table fails there instead of re-sending in production.
 */
export function deliveryLedger(sql: () => SQL): NoticeLedger {
  return {
    recorded: async (dedupeKey) => {
      const rows = await sql()<{ found: number }[]>`
        SELECT 1 AS "found" FROM "notify_deliveries" WHERE "dedupeKey" = ${noticeDedupeKey(dedupeKey)} LIMIT 1
      `;
      return rows.length > 0;
    },
  };
}
