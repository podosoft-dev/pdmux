import type { DataSource } from "typeorm";

/**
 * What the program before the default (0.27.0) knew of each session's two switches, as rows of `session_automation_choices`.
 *
 * - A row of `session_automations` meant "allowed": on for automated input, and on for the wake where it was on. A wake
 *   that was off there stays undecided, because off was the value nobody had touched.
 * - ⚠ AN OFF WAS NO ROW AT ALL, so a session somebody had closed would look undecided, and take input by the default from
 *   the first minute. The audit trail has it: every change names the host, the backend and the session's key. The last one
 *   of each session and switch counts, and is carried where it is an off.
 *
 * ⚠ ONCE IN THE MIGRATION IS NOT ENOUGH. The older server goes on until it is replaced, and what somebody switches off there
 * reaches only its own table and the trail; so does what is switched while a server is back on it. So the migration does
 * this, and every start of this program does it again before it answers anybody (`carryOlderChoices`). What was read is
 * not read twice: `READ_UPTO` keeps the time of the newest change there was. Without it, the off of a session that
 * ended long ago would come back at each start, for whichever session has its number by then.
 *
 * ⚠ WHAT THE AUDIT TRAIL DOES NOT HAVE IS UNDECIDED: audit was turned off, or the entry was older than
 * `AUDIT_LOG_RETENTION_DAYS`. A tmux number an old entry names may be another session's by now; that one is then off until
 * somebody switches it on, and one that is gone loses its row with its host's reports (`off-life.ts`). The trail has no
 * organization, so a carried off gets the one its host is in. ⚠ NOR DOES IT HAVE WHEN tmux MADE THE SESSION: a row that had the
 * time loses it with an off from the trail, or that off would be taken for an earlier session's and forgotten.
 *
 * Reads the trail by `IDX_audit_logs_action_createdAt`, for five actions: the rest of the table is not read, however large
 * it is. The same statements run on PostgreSQL and on the desktop's SQLite.
 */
export type CarryDialect = "postgres" | "sqlite";

const INTO = `INSERT INTO "session_automation_choices"
  ("hostId", "backend", "sessionKey", "organizationId", "enabled", "enabledByKey", "wakeOnNotes", "wakeOnNotesByKey", "decidedById", "decidedByName", "decidedAt", "createdAt")`;

const ALLOWED = `${INTO}
SELECT "hostId", "backend", "sessionKey", "organizationId", true, NULL, CASE WHEN "wakeOnNotes" THEN true END, NULL,
  "enabledById", "enabledByName", "createdAt", "createdAt"
FROM "session_automations" WHERE true
ON CONFLICT ("hostId", "backend", "sessionKey") DO NOTHING`;

type Switch = "enabled" | "wakeOnNotes";

/**
 * On the audit entry of a change this program made: `session_automation_choices` has it already. ⚠ WITHOUT IT THE ENTRY IS
 * TAKEN FOR THE OLDER PROGRAM'S and read once more at the next start.
 */
export const KEPT_AS_CHOICE = { choice: true } as const;

/** The row of `app_setting` with the time of the newest change that was read. */
const READ_UPTO = "sessionChoicesCarriedUpTo";

const CHANGES = `"action" IN ('session.automation.enable', 'session.automation.disable', 'note.wake.enable', 'note.wake.disable', 'mcp.tool.session_automation_set')
    AND "targetType" = 'host'`;

/**
 * The sessions whose last recorded change of one switch, since the trail was read before, is an off the older program made.
 * `NULL` is the switch the statement says nothing of. ⚠ WHERE THE OLDER PROGRAM STILL HAS THE SESSION ALLOWED, ITS ROW IS THE
 * LATER WORD: an off took the row away. `timed`: the table keeps when a session was created, which an off from the trail ends.
 */
function closed(column: Switch, dialect: CarryDialect, unread: string, timed: boolean): string {
  // SQLite keeps the metadata as text, and refuses the whole statement over one that is not JSON.
  const said = (field: string): string =>
    dialect === "postgres" ? `"metadata"->>'${field}'` : `CASE WHEN json_valid("metadata") THEN "metadata"->>'${field}' END`;
  const mcp = `"action" = 'mcp.tool.session_automation_set'`;
  const values = (value: string, byKey: string): string => (column === "enabled" ? `${value}, ${byKey}, NULL, NULL` : `NULL, NULL, ${value}, ${byKey}`);
  return `${INTO}
WITH "changes" AS (
  SELECT "id", "targetId", "actorId", "actorName", "createdAt", ${said("backend")} AS "backend", ${said("sessionKey")} AS "sessionKey",
    CASE WHEN "action" LIKE 'note.wake.%' OR (${mcp} AND ${said("enabled")} IS NULL) THEN 'wakeOnNotes' ELSE 'enabled' END AS "switch",
    CASE WHEN "action" LIKE '%.disable' OR (${mcp} AND CAST(COALESCE(${said("enabled")}, ${said("wakeOnNotes")}) AS text) IN ('false', '0')) THEN 1 ELSE 0 END AS "off",
    CASE WHEN ${mcp} OR ${said("apiKey")} IS NOT NULL THEN true ELSE false END AS "byKey",
    CASE WHEN ${said("choice")} IS NULL THEN 1 ELSE 0 END AS "older"
  FROM "audit_logs"
  WHERE ${CHANGES}${unread}
), "ranked" AS (
  SELECT "changes".*, ROW_NUMBER() OVER (PARTITION BY "targetId", "backend", "sessionKey" ORDER BY "createdAt" DESC, "off" DESC, "id") AS "place"
  FROM "changes" WHERE "switch" = '${column}'
)
SELECT "hosts"."id", "ranked"."backend", "ranked"."sessionKey", "hosts"."organizationId", ${values("false", `"ranked"."byKey"`)},
  substr(COALESCE("ranked"."actorId", 'unknown'), 1, 128), substr(COALESCE("ranked"."actorName", 'MCP'), 1, 255), "ranked"."createdAt", "ranked"."createdAt"
FROM "ranked" JOIN "hosts" ON CAST("hosts"."id" AS text) = "ranked"."targetId"
WHERE "ranked"."place" = 1 AND "ranked"."off" = 1 AND "ranked"."older" = 1 AND "ranked"."backend" IN ('tmux', 'native') AND length("ranked"."sessionKey") BETWEEN 1 AND 64
  AND NOT EXISTS (SELECT 1 FROM "session_automations" "allowed" WHERE "allowed"."hostId" = "hosts"."id" AND "allowed"."backend" = "ranked"."backend"
    AND "allowed"."sessionKey" = "ranked"."sessionKey"${column === "wakeOnNotes" ? ` AND "allowed"."wakeOnNotes"` : ""})
ON CONFLICT ("hostId", "backend", "sessionKey") DO UPDATE SET "${column}" = false, "${column}ByKey" = excluded."${column}ByKey"${timed ? `, "sessionCreatedAt" = NULL` : ""}
WHERE COALESCE("session_automation_choices"."${column}", true)`;
}

interface CarryRunner {
  query(sql: string): Promise<unknown>;
  hasTable(name: string): Promise<boolean>;
}

/** The changes after the newest one that was read; all of them where none was. */
const after = (dialect: CarryDialect): string =>
  ` AND "createdAt" > (SELECT CAST("value" AS ${dialect === "postgres" ? "timestamptz" : "text"}) FROM "app_setting" WHERE "key" = '${READ_UPTO}')`;

/** Keeps the time of the newest change there is; where there is none after the last one, that stays. */
const remember = (unread: string): string => `INSERT INTO "app_setting" ("key", "value", "updatedAt")
SELECT '${READ_UPTO}', CAST("newest" AS text), CURRENT_TIMESTAMP FROM (SELECT MAX("createdAt") AS "newest" FROM "audit_logs" WHERE ${CHANGES}${unread}) AS "read"
WHERE "newest" IS NOT NULL
ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value", "updatedAt" = excluded."updatedAt"`;

/**
 * Brings `session_automation_choices` up to what the older program knows; the caller has the transaction. ⚠ THE MIGRATION THAT
 * MAKES THE TABLE CALLS IT BEFORE `sessionCreatedAt` IS THERE (`1797401100000`), so only a caller after that one says `timed`.
 */
export async function carryChoices(runner: CarryRunner, dialect: CarryDialect, timed = false): Promise<void> {
  await runner.query(ALLOWED);
  if (!(await runner.hasTable("audit_logs")) || !(await runner.hasTable("app_setting"))) return;
  const read = (await runner.query(`SELECT "value" FROM "app_setting" WHERE "key" = '${READ_UPTO}'`)) as unknown[];
  const unread = read.length > 0 ? after(dialect) : "";
  await runner.query(closed("enabled", dialect, unread, timed));
  await runner.query(closed("wakeOnNotes", dialect, unread, timed));
  await runner.query(remember(unread));
}

/** Forgets until when the trail was read, for when the table it was read into goes. */
export async function forgetCarried(runner: CarryRunner): Promise<void> {
  if (await runner.hasTable("app_setting")) await runner.query(`DELETE FROM "app_setting" WHERE "key" = '${READ_UPTO}'`);
}

/**
 * The same at every start, before the server answers anybody or hears from a host. One that fails keeps the server from being
 * ready, and it is tried again: a session somebody closed is not opened over it.
 *
 * Two servers that start together do it one after the other, and the second finds nothing left to read.
 */
export async function carryOlderChoices(source: DataSource): Promise<void> {
  const dialect: CarryDialect = source.options.type === "postgres" ? "postgres" : "sqlite";
  const runner = source.createQueryRunner();
  try {
    await runner.startTransaction();
    if (dialect === "postgres") await runner.query(`SELECT pg_advisory_xact_lock(hashtextextended('${READ_UPTO}', 0))`);
    await carryChoices(runner, dialect, true);
    await runner.commitTransaction();
  } catch (error: unknown) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}
