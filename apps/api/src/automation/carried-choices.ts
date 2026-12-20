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
 * ⚠ WHAT THE AUDIT TRAIL DOES NOT HAVE IS UNDECIDED: audit was turned off, or the entry was older than
 * `AUDIT_LOG_RETENTION_DAYS`. A tmux number an old entry names may be another session's by now; that one is then off until
 * somebody switches it on, and one that is gone loses its row with its host's first report. The trail has no organization,
 * so a carried off gets the one its host is in.
 *
 * Reads the trail by `IDX_audit_logs_action_createdAt`, for five actions, without a bound in time: the rest of the table
 * is not read, however large it is. The same statements run on PostgreSQL and on the desktop's SQLite.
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
 * The sessions whose last recorded change of one switch was an off. `NULL` is the switch the statement says nothing of; a
 * row that is there already keeps what it says of this one.
 */
function closed(column: Switch, dialect: CarryDialect): string {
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
    CASE WHEN ${mcp} OR ${said("apiKey")} IS NOT NULL THEN true ELSE false END AS "byKey"
  FROM "audit_logs"
  WHERE "action" IN ('session.automation.enable', 'session.automation.disable', 'note.wake.enable', 'note.wake.disable', 'mcp.tool.session_automation_set')
    AND "targetType" = 'host'
), "ranked" AS (
  SELECT "changes".*, ROW_NUMBER() OVER (PARTITION BY "targetId", "backend", "sessionKey" ORDER BY "createdAt" DESC, "off" DESC, "id") AS "place"
  FROM "changes" WHERE "switch" = '${column}'
)
SELECT "hosts"."id", "ranked"."backend", "ranked"."sessionKey", "hosts"."organizationId", ${values("false", `"ranked"."byKey"`)},
  substr(COALESCE("ranked"."actorId", 'unknown'), 1, 128), substr(COALESCE("ranked"."actorName", 'MCP'), 1, 255), "ranked"."createdAt", "ranked"."createdAt"
FROM "ranked" JOIN "hosts" ON CAST("hosts"."id" AS text) = "ranked"."targetId"
WHERE "ranked"."place" = 1 AND "ranked"."off" = 1 AND "ranked"."backend" IN ('tmux', 'native') AND length("ranked"."sessionKey") BETWEEN 1 AND 64
ON CONFLICT ("hostId", "backend", "sessionKey") DO UPDATE SET "${column}" = false, "${column}ByKey" = excluded."${column}ByKey"
WHERE "session_automation_choices"."${column}" IS NULL`;
}

interface CarryRunner {
  query(sql: string): Promise<unknown>;
  hasTable(name: string): Promise<boolean>;
}

/** Fills `session_automation_choices`, which is there; the caller has the transaction. */
export async function carryChoices(runner: CarryRunner, dialect: CarryDialect): Promise<void> {
  await runner.query(ALLOWED);
  if (!(await runner.hasTable("audit_logs"))) return;
  await runner.query(closed("enabled", dialect));
  await runner.query(closed("wakeOnNotes", dialect));
}

/** The desktop has no migrations to say that this ran, so the database's own version number does: 1 is this step. */
const DESKTOP_STEP = 1;

/**
 * The same on the desktop's SQLite, once, after its tables were made from the entities. The step and its number are stored
 * together, so a launch that stops in between does it again and one after it does not.
 */
export async function carryChoicesOnDesktop(source: DataSource): Promise<void> {
  const runner = source.createQueryRunner();
  try {
    const [row] = (await runner.query("PRAGMA user_version")) as { user_version: number }[];
    if ((row?.user_version ?? 0) >= DESKTOP_STEP) return;
    await runner.startTransaction();
    await carryChoices(runner, "sqlite");
    await runner.query(`PRAGMA user_version = ${DESKTOP_STEP}`);
    await runner.commitTransaction();
  } catch (error: unknown) {
    if (runner.isTransactionActive) await runner.rollbackTransaction();
    throw error;
  } finally {
    await runner.release();
  }
}
