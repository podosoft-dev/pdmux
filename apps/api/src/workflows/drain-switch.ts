import type { EntityManager } from "typeorm";

import { AppException } from "../common/app-exception";

/**
 * The server's drain: while it is on no run starts, and what is under way goes on to its end (`workflow-drain.ts`).
 *
 * It is two rows of PodoKit's key/value settings, so it is there after a restart and the same for every server process.
 *
 * ⚠ READ FROM THE DATABASE EVERY TIME, NEVER KEPT. `workflowsEnabled` is kept for three seconds, which is fine for a
 * switch that each step asks again. A start that went by an answer three seconds old would begin a run after the page
 * had said that nothing runs any more.
 */

/** `true` while the server drains. The row's time is when it was last turned. */
const SWITCH = "workflowsDraining";
/** The name of the person who turned it last, for the page. */
const TURNED_BY = "workflowsDrainingBy";

/**
 * Every start holds this lock shared, and the turn of the switch takes it alone (`oneStartAtATime`). So a start is either
 * committed before the switch is, and counted among the runs that go on, or it finds the switch on.
 */
export const DRAIN_LOCK = "workflow-drain";

/** True while the server starts runs. It stands in the statement that starts one, beside the run's other limits. */
export const NOT_DRAINING = `NOT EXISTS (SELECT 1 FROM "app_setting" "drain" WHERE "drain"."key" = '${SWITCH}' AND "drain"."value" = 'true')`;

export interface DrainState {
  on: boolean;
  /** When it was last turned, on or off; null when it never was. */
  at: Date | null;
  by: string | null;
}

/** The switch when a server has none, and when nobody ever turned it. */
export const NEVER_DRAINED: DrainState = { on: false, at: null, by: null };

/** Until when the drain held runs back: a run recorded by then waited for it. Null when there was none, and while it still does. */
export function drainEndOf(state: DrainState): Date | null {
  return state.on ? null : state.at;
}

export async function readDrain(manager: EntityManager): Promise<DrainState> {
  const rows = (await manager.query(`SELECT "key", "value", "updatedAt" FROM "app_setting" WHERE "key" IN ('${SWITCH}', '${TURNED_BY}')`)) as Array<{ key: string; value: string; updatedAt: Date | string }>;
  const row = rows.find((candidate) => candidate.key === SWITCH);
  if (!row) return NEVER_DRAINED;
  return { on: row.value === "true", at: new Date(row.updatedAt), by: rows.find((candidate) => candidate.key === TURNED_BY)?.value ?? null };
}

/**
 * Why a start that cannot wait in the queue is refused while the server drains. An `ended` run was to go on at one of its
 * steps; a `queued` one was to start before its turn, and has no step yet.
 */
export function drainRefusal(revision: number, run: "ended" | "queued" = "ended"): AppException {
  const instead = run === "queued"
    ? "This run stays in the queue and starts by itself once it does"
    : "Try again once it does, or continue the run from this step, which waits in the queue";
  return new AppException(
    "SERVER_DRAINING",
    `The server starts no runs now: an administrator holds new ones back, for an upgrade for example. ${instead}`,
    409,
    { revision },
  );
}

export class DrainSwitch {
  constructor(private readonly manager: EntityManager, private readonly now: () => number = Date.now) {}

  read(): Promise<DrainState> {
    return readDrain(this.manager);
  }

  /** Turns the drain on or off. False when it was so already: who turned it, and when, then stays. */
  async turn(on: boolean, by: string): Promise<boolean> {
    const postgres = this.manager.connection.options.type === "postgres";
    const work = async (manager: EntityManager): Promise<boolean> => {
      if (postgres) await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [DRAIN_LOCK]);
      if ((await readDrain(manager)).on === on) return false;
      await this.write(manager, SWITCH, String(on));
      await this.write(manager, TURNED_BY, by);
      return true;
    };
    return postgres ? this.manager.transaction("READ COMMITTED", work) : this.manager.transaction(work);
  }

  private async write(manager: EntityManager, key: string, value: string): Promise<void> {
    const [keyAt, valueAt, timeAt] = [0, 1, 2].map((index) => manager.connection.driver.createParameter(`p${index}`, index));
    await manager.query(
      `INSERT INTO "app_setting" ("key", "value", "updatedAt") VALUES (${keyAt}, ${valueAt}, ${timeAt})
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = EXCLUDED."updatedAt"`,
      [key, value, new Date(this.now()).toISOString()],
    );
  }
}
