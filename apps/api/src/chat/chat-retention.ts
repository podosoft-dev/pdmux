import type { DataSource } from "typeorm";

import { cutoff, MAX_CONVERSATION_DAYS } from "../conversations/retention";
import { MAX_NOTE_RETENTION_DAYS } from "../fleet/fleet-settings";
import { runSql } from "./chat-query";

/** The longest anything a person can see is kept, whichever organization and whichever kind. */
export function longestRetentionDays(): number {
  return Math.max(MAX_CONVERSATION_DAYS, MAX_NOTE_RETENTION_DAYS);
}

/**
 * Removes rows that say nothing any more. ⚠ NEITHER REMOVAL CAN MAKE A SEEN MESSAGE UNSEEN:
 * - A message at or before an old mark is older than the longest retention, so it is neither shown nor counted.
 *   A note a session can still receive is younger than a day, so it is not among them.
 * - A time no newer than its owner's earliest `since` covers nothing that `since` does not: every organization with a
 *   `since` has one at least as late, and an organization without one gets "now" at its first use, later still.
 *   `since` only moves forward.
 *
 * And the rows of a person or an organization that was removed go: nothing else removes what is kept per person.
 */
export async function sweepChatSeen(db: DataSource, now: number): Promise<void> {
  const oldest = cutoff(now, longestRetentionDays());
  await runSql(db.manager, `DELETE FROM "chat_seen" WHERE ("notesAt" IS NULL OR "notesAt" < :oldest) AND ("answersAt" IS NULL OR "answersAt" < :oldest)`, { oldest });
  const covered = (column: string, since: string): string =>
    `("chat_seen"."${column}" IS NULL OR "chat_seen"."${column}" <= (SELECT MIN(owner."${since}") FROM "chat_seen_since" owner WHERE owner."userId" = "chat_seen"."userId"))`;
  await runSql(db.manager, `DELETE FROM "chat_seen" WHERE ${covered("notesAt", "notesSince")} AND ${covered("answersAt", "answersSince")}`, {});

  const runner = db.createQueryRunner();
  try {
    if (await runner.hasTable("user")) {
      for (const table of ["chat_seen", "chat_seen_since"]) {
        await runner.query(`DELETE FROM "${table}" WHERE NOT EXISTS (SELECT 1 FROM "user" u WHERE u."id" = "${table}"."userId")`);
      }
    }
    if (await runner.hasTable("organization")) {
      await runner.query(`DELETE FROM "chat_seen_since" WHERE "organizationId" NOT LIKE 'personal:%'
        AND NOT EXISTS (SELECT 1 FROM "organization" o WHERE o."id" = "chat_seen_since"."organizationId")`);
    }
  } finally {
    await runner.release();
  }
}
