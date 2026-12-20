import { authQueryDatabase, readAppSettings } from "../auth/db";

/**
 * May pdmux type into sessions at all? The `automationEnabled` app flag.
 *
 * Read through a pool query for the reason `mcp/mcp-enabled.ts` gives: the settings
 * service caches per process, and a switch that works on one replica is not a switch.
 *
 * ⚠ IT FAILS CLOSED — the opposite of `mcpEnabled()`. That one keeps working
 * tools working through a database blip; this one decides whether a terminal gets
 * text nobody typed, and a read that failed is not a yes.
 */
const TTL_MS = 3_000;

let cached = false;
let fetchedAt = 0;

export type AutomationEnabled = () => Promise<boolean>;

export async function automationEnabled(): Promise<boolean> {
  if (Date.now() - fetchedAt < TTL_MS) return cached;
  try {
    const rows = await readAppSettings();
    // A missing row is the shipped default: off.
    cached = rows.find((candidate) => candidate.key === "automationEnabled")?.value === "true";
  } catch {
    cached = false;
  }
  fetchedAt = Date.now();
  return cached;
}

/**
 * Since when it is on, in ms by the database's clock; null while it is off, or cannot be read. ⚠ THE SETTINGS FORM CAN
 * SAVE A FLAG IT DID NOT CHANGE, and that moves this too: it is never earlier than the moment somebody switched it on.
 */
export async function automationEnabledSince(): Promise<number | null> {
  try {
    const sql = authQueryDatabase();
    const [row] = await sql<{ value: string; updatedAt: Date | string }[]>`
      SELECT "value", "updatedAt" FROM "app_setting" WHERE "key" = ${"automationEnabled"}
    `;
    if (row?.value !== "true") return null;
    // SQLite's CURRENT_TIMESTAMP is UTC, and does not say so.
    const at = new Date(typeof row.updatedAt === "string" && !/(Z|[+-]\d\d:?\d\d)$/.test(row.updatedAt) ? `${row.updatedAt.replace(" ", "T")}Z` : row.updatedAt);
    return Number.isNaN(at.getTime()) ? null : at.getTime();
  } catch {
    return null;
  }
}

/** For specs: the cache is module state, and a test must not inherit another's. */
export function resetAutomationEnabledCache(): void {
  cached = false;
  fetchedAt = 0;
}
