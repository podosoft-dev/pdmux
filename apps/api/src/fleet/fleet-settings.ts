/**
 * Typed view over the `fleet_settings` key/value rows, with the defaults an
 * install runs on before an admin ever opens the settings page.
 *
 * The parsing lives in pure functions so the clamping rules (which exist because
 * a bad value reaches every agent on the fleet) can be unit-tested without a DB.
 */

export interface FleetSettings {
  /** Seconds between agent heartbeats. Matches agentConfigSchema's bounds. */
  heartbeatSec: number;
  /** Seconds between git collection passes on the agent. */
  gitIntervalSec: number;
  /** Roots the agent scans for checkouts. */
  gitRoots: string[];
  /** Commits per repo in the graph window. */
  gitLimit: number;
  /** Max NEW commit details per repo per pass — bounds a cold start. */
  gitDetailBudget: number;
  /** Coding-agent providers whose usage windows the agent reports. */
  usageProviders: string[];
  /** How often the agent re-reads provider usage (far costlier than a heartbeat). */
  usageIntervalSec: number;
  /** Per-service probe timeout — a hung port must not delay the whole heartbeat. */
  probeTimeoutMs: number;
  /** Cap on `git status` entries reported for one repo. */
  statusFileCap: number;
  /** Cap on a stored commit message body. */
  bodyMaxChars: number;
  /** Terminal output buffered per pane (agent side) before oldest bytes are dropped.
   *  The relay uses the same number as its own per-pane budget toward the browser. */
  terminalBufferBytes: number;
  /**
   * Seconds between stored metric samples. Heartbeats arrive every few seconds;
   * storing each one would write ~17k rows per host per day to draw a graph whose
   * pixels are 30s apart.
   */
  metricStepSec: number;
  /** Days of metric history kept before the prune job deletes it. */
  metricRetentionDays: number;
  /**
   * Days a workflow run that only checked is kept (`WorkflowRun.checkOnly`). Real runs keep their own
   * thirty days. The newest check-only run of each workflow is always kept, whatever this says, so a
   * workflow's row can still say when it last checked.
   *
   * ⚠ NOT PUSHED TO AGENTS: a server-side retention rule, like `staleHostRetentionDays`.
   */
  workflowQuietRunRetentionDays: number;
  /**
   * How many workflow runs of one owner may go at once in this organization; more wait in line
   * (`run-places.ts`). Each organization counts its own.
   *
   * ⚠ NOT PUSHED TO AGENTS: the server's engine alone reads it.
   */
  workflowRunsPerOwner: number;
  /**
   * Days the text of a session note is kept for people after it was sent (`docs/SESSION-NOTES.md`).
   * A session still receives a note for a day at most, whatever this says. `0` keeps nothing past
   * that: a note is gone once no session can receive it.
   *
   * ⚠ NOT PUSHED TO AGENTS: a server-side retention rule, like the one above.
   */
  sessionNoteRetentionDays: number;
  /**
   * Days a host may stay silent before the sweep DELETES IT. `0` disables the
   * sweep entirely, and that is the default.
   *
   * ⚠ OFF BY DEFAULT, AND IT HAS TO BE. Any non-zero default would, at the moment
   * the upgrade lands, delete every host that was already past the window —
   * machines nobody chose to remove, on the schedule of a migration. And the
   * delete is not recoverable: a host row takes its agent tokens, enrollment
   * codes, services and collected history with it by `ON DELETE CASCADE`, so the
   * machine is refused until somebody re-registers it and re-runs the installer.
   * An operator opts in; nobody is opted in by shipping.
   *
   * ⚠ NOT PUSHED TO AGENTS. Unlike the collector knobs above, this is a
   * server-side retention rule — `buildAgentConfig` lists its fields explicitly,
   * so this one stays out of the agent's config frame by construction.
   */
  staleHostRetentionDays: number;
  /**
   * Whether this fleet accepts FLEET-WIDE MCP tokens (`pdmux_usr_…`). Host-scoped
   * keys (`pdmux_mcp_…`) are unaffected either way.
   *
   * ⚠ OFF BY DEFAULT, FOR THE REASON DIRECTLY ABOVE. `staleHostRetentionDays` is
   * off because a non-zero default would, at the moment the upgrade lands, act on
   * machines nobody pointed at. This is the same mistake in a different column: a
   * credential that reaches every host in the scope — and at admin tier can delete
   * them — must not arrive switched on in fleets nobody consulted. An operator opts
   * in; nobody is opted in by shipping.
   *
   * ⚠ TURNING IT OFF DOES NOT REVOKE ANYTHING. Existing tokens stop working
   * immediately and start again if it is turned back on. The screen says so, because
   * "off" reading as "revoked" is the misunderstanding that costs somebody a
   * credential they thought was dead.
   *
   * ⚠ NOT PUSHED TO AGENTS. `buildAgentConfig` lists its fields explicitly, so this
   * stays out of the agent's config frame by construction — a credential policy has
   * no business on that path.
   *
   * ⚠ THE FIRST BOOLEAN IN THIS FILE. `NUMBER_BOUNDS`/`clampNumber` do not apply to
   * it; `encodeSetting` already handles it through `String(value)`.
   */
  mcpUserTokens: boolean;
  /**
   * Whether the server sends an outdated agent the newest build by itself, when it
   * connects (`AgentAutoUpdateService`). On by default: a release whose agent half
   * waits for somebody to press a button is a release some hosts never get, and
   * nobody notices.
   *
   * ⚠ NOT PUSHED TO AGENTS. It is the server's decision; the agent installs what
   * it is sent either way.
   */
  agentAutoUpdate: boolean;
  /**
   * Stops every automated input into this fleet's sessions: queued dispatches are
   * refused when their turn comes, and new ones are refused at once. The stop button
   * for automation, next to each session's own switch and each host's own `"dispatch":
   * false`.
   *
   * ⚠ NOT PUSHED TO AGENTS. The server stops sending; the agents are not told.
   */
  automationPaused: boolean;
  /**
   * Whether agents may install AI CLI hooks by themselves. On by default (2026-12-16 decision).
   * Off turns it off for every host of the organization and has an agent take its own hooks out.
   *
   * ⚠ ONLY A REFUSAL REACHES AGENTS: `buildAgentConfig` sends `hooks.auto: false` when this is off
   * and sends nothing when it is on, so the server can never turn on what a host or a person turned off.
   */
  agentHooks: boolean;
  /**
   * Whether automated input may go into a session nobody decided for (`automation/session-switches.ts`). On by default
   * (2026-12-19 decision): every API key at `operate`, workflow and MCP client of the organization can then type into
   * its idle AI CLIs. What somebody chose for one session stands above it.
   *
   * ⚠ NOT PUSHED TO AGENTS, like the pause above.
   */
  automatedInputDefault: boolean;
  /**
   * Whether a note that waits may wake a session nobody decided for (`notes/note-wake.ts`). On by default, and only
   * where automated input may go in.
   *
   * ⚠ NOT PUSHED TO AGENTS, like the line above.
   */
  wakeOnNotesDefault: boolean;
}

export const FLEET_SETTING_DEFAULTS: FleetSettings = {
  heartbeatSec: 5,
  gitIntervalSec: 120,
  gitRoots: [],
  gitLimit: 300,
  gitDetailBudget: 120,
  usageProviders: ["claude", "codex"],
  // Mirrors of the protocol's own defaults — an install that never touches the
  // settings page must behave exactly like the contract says it does.
  usageIntervalSec: 60,
  probeTimeoutMs: 2000,
  statusFileCap: 300,
  bodyMaxChars: 1200,
  terminalBufferBytes: 262_144,
  metricStepSec: 30,
  metricRetentionDays: 7,
  workflowQuietRunRetentionDays: 1,
  workflowRunsPerOwner: 5,
  sessionNoteRetentionDays: 30,
  // 0 = never remove a host automatically. See the field's comment: this is the
  // one default whose other values delete data the operator did not point at.
  staleHostRetentionDays: 0,
  // Off for the same reason as the line above: an upgrade must not hand a fleet a
  // credential shape it never asked for.
  mcpUserTokens: false,
  agentAutoUpdate: true,
  automationPaused: false,
  agentHooks: true,
  automatedInputDefault: true,
  wakeOnNotesDefault: true,
};

export const FLEET_SETTING_KEYS = Object.keys(FLEET_SETTING_DEFAULTS) as (keyof FleetSettings)[];

/** Inclusive bounds; a value outside them is clamped, never rejected, because a
 *  stale client sending 0 must not stop the fleet from collecting anything. */
const NUMBER_BOUNDS: Record<string, { min: number; max: number }> = {
  heartbeatSec: { min: 1, max: 3600 },
  gitIntervalSec: { min: 10, max: 86_400 },
  gitLimit: { min: 10, max: 2000 },
  gitDetailBudget: { min: 0, max: 1000 },
  usageIntervalSec: { min: 10, max: 3600 },
  probeTimeoutMs: { min: 100, max: 10_000 },
  statusFileCap: { min: 10, max: 2000 },
  bodyMaxChars: { min: 200, max: 20_000 },
  terminalBufferBytes: { min: 4096, max: 4_000_000 },
  metricStepSec: { min: 5, max: 3600 },
  metricRetentionDays: { min: 1, max: 3650 },
  workflowQuietRunRetentionDays: { min: 1, max: 30 },
  workflowRunsPerOwner: { min: 1, max: 50 },
  // 0 is a value here too: keep no history of notes.
  sessionNoteRetentionDays: { min: 0, max: 90 },
  // ⚠ `min: 0` IS LOAD-BEARING: like the key above, this is one where 0 is a value
  // rather than a stale client's mistake: it is the off switch. Clamping it to 1
  // the way `metricRetentionDays` is clamped would turn "never remove a host" into
  // "remove every host silent for a day" — the exact accident this setting is
  // written to make impossible. There is deliberately nothing between 0 and 1
  // either: a window shorter than a day deletes a machine that is rebooting.
  staleHostRetentionDays: { min: 0, max: 3650 },
};

/** The longest an organization can have its session notes kept for people. */
export const MAX_NOTE_RETENTION_DAYS = NUMBER_BOUNDS.sessionNoteRetentionDays!.max;

function clampNumber(key: string, value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  const bounds = NUMBER_BOUNDS[key];
  const rounded = Math.round(value);
  if (!bounds) return rounded;
  return Math.min(bounds.max, Math.max(bounds.min, rounded));
}

/** Serialize one setting for storage. Lists are JSON so a path with a comma survives. */
export function encodeSetting(_key: keyof FleetSettings, value: unknown): string {
  if (Array.isArray(value)) return JSON.stringify(value.map((v) => String(v)));
  return String(value);
}

function decodeList(raw: string, fallback: string[]): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map((v) => String(v));
  } catch {
    // Pre-JSON rows (and hand-edited ones) are comma-separated; accept both.
    const parts = raw.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return parts;
  }
  return fallback;
}

/** Merge stored rows onto the defaults. Unknown keys and unparsable values are ignored. */
export function resolveFleetSettings(rows: { key: string; value: string }[]): FleetSettings {
  const out: FleetSettings = { ...FLEET_SETTING_DEFAULTS, gitRoots: [...FLEET_SETTING_DEFAULTS.gitRoots], usageProviders: [...FLEET_SETTING_DEFAULTS.usageProviders] };
  for (const row of rows) {
    switch (row.key) {
      case "gitRoots":
        out.gitRoots = decodeList(row.value, FLEET_SETTING_DEFAULTS.gitRoots);
        break;
      case "usageProviders":
        out.usageProviders = decodeList(row.value, FLEET_SETTING_DEFAULTS.usageProviders);
        break;
      case "heartbeatSec":
      case "gitIntervalSec":
      case "gitLimit":
      case "gitDetailBudget":
      case "usageIntervalSec":
      case "probeTimeoutMs":
      case "statusFileCap":
      case "bodyMaxChars":
      case "terminalBufferBytes":
      case "metricStepSec":
      case "metricRetentionDays":
      case "workflowQuietRunRetentionDays":
      case "workflowRunsPerOwner":
      case "sessionNoteRetentionDays":
      case "staleHostRetentionDays":
        out[row.key] = clampNumber(row.key, Number(row.value), FLEET_SETTING_DEFAULTS[row.key]);
        break;
      case "mcpUserTokens":
        // Only the exact string turns it on. Anything else — a hand-edited row, a
        // half-written value — leaves the safer default in place.
        out.mcpUserTokens = row.value === "true";
        break;
      case "agentAutoUpdate":
        // The reverse of the switch above: only the exact string turns it off.
        out.agentAutoUpdate = row.value !== "false";
        break;
      case "automationPaused":
        // A stop switch: only the exact string releases it, so a damaged row stops.
        out.automationPaused = row.value !== "false";
        break;
      case "agentHooks":
        // Like the update switch: only the exact string turns it off.
        out.agentHooks = row.value !== "false";
        break;
      case "automatedInputDefault":
      case "wakeOnNotesDefault":
        // ⚠ ON WITHOUT A ROW, OFF WITH A DAMAGED ONE: nothing is typed on a value nobody can read.
        out[row.key] = row.value === "true";
        break;
      default:
        break;
    }
  }
  return out;
}
