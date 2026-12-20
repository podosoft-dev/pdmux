import { In, IsNull, type Repository } from "typeorm";

import { AppException } from "../common/app-exception";
import type { FleetSettings } from "../fleet/fleet-settings";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import { ProductLogger } from "../logging/product-logger";
import type { SessionAutomationChoice } from "./session-automation-choice.entity";
import type { SessionAutomation } from "./session-automation.entity";

/** A session, as its switches are keyed. */
export interface SwitchRef {
  hostId: string;
  backend: "native" | "tmux";
  sessionKey: string;
}

/** Where a switch's value comes from: somebody chose it for this session, or the organization's default. */
export type SwitchSource = "session" | "organization";

/** The two switches of a session as they hold now. */
export interface SwitchState {
  /** Whether automated input may go into the session. */
  enabled: boolean;
  enabledFrom: SwitchSource;
  /** Whether a note that waits may wake it. Never true while `enabled` is false. */
  wakeOnNotes: boolean;
  wakeOnNotesFrom: SwitchSource;
}

export interface SwitchDefaults {
  enabled: boolean;
  wakeOnNotes: boolean;
}

export interface SwitchChange {
  enabled?: boolean;
  wakeOnNotes?: boolean;
}

/**
 * Who changes a switch: a person signed in, a key of the read-and-write grade, or one of the admin grade. What comes over
 * MCP is a key. ⚠ NOT OPTIONAL ANYWHERE: a caller that forgot to say it would pass for a person.
 */
export type SwitchHand = "person" | "key" | "admin-key";

export interface SwitchCaller {
  id: string;
  name: string;
  by: SwitchHand;
}

type Choice = Pick<SessionAutomationChoice, "organizationId" | "enabled" | "wakeOnNotes">;
type Choices = Pick<SessionAutomationChoice, "enabled" | "enabledByKey" | "wakeOnNotes" | "wakeOnNotesByKey">;

/**
 * Choice, then default. ⚠ THE ONE PLACE THAT SAYS WHAT A SESSION TAKES: the gate, the wake, the host view, workflows
 * and MCP all come here.
 *
 * A host can move to another organization with its sessions. What was allowed in the first one is not allowed by the
 * second, so there such a choice can only refuse.
 */
export function switchState(choice: Choice | null | undefined, defaults: SwitchDefaults, organizationId: string): SwitchState {
  const chosen = (value: boolean | null | undefined): boolean | null =>
    value === false || choice?.organizationId === organizationId ? value ?? null : null;
  const enabled = chosen(choice?.enabled);
  const wake = chosen(choice?.wakeOnNotes);
  const allowed = enabled ?? defaults.enabled;
  return {
    enabled: allowed,
    enabledFrom: enabled === null ? "organization" : "session",
    wakeOnNotes: allowed && (wake ?? defaults.wakeOnNotes),
    wakeOnNotesFrom: wake === null ? "organization" : "session",
  };
}

interface Chosen {
  value: boolean | null;
  byKey: boolean | null;
}

/**
 * One switch after a change, or a refusal. ⚠ WHAT A PERSON SWITCHED OFF, A KEY DOES NOT SWITCH ON AGAIN unless it is of the
 * admin grade: it is how somebody keeps automated input out of their session, and every program with a key could undo it.
 * An off whose maker is not known counts as a person's, and a key that repeats a person's off does not make it its own.
 */
function changed(before: Chosen, to: boolean | undefined, by: SwitchHand, what: string): Chosen {
  if (to === undefined) return before;
  const offByPerson = before.value === false && before.byKey !== true;
  if (to && offByPerson && by === "key") {
    throw new AppException(
      "AUTOMATION_OFF_BY_PERSON",
      `A person switched ${what} off for this session, so this key cannot switch it on again. A person can, in the session's pane menu, and so can a key of the admin tier.`,
      403,
    );
  }
  return { value: to, byKey: by !== "person" && !(offByPerson && !to) };
}

/**
 * The row of a session after a change by `organizationId`. An on of another organization, which the host was in before,
 * ends here: written back under the new one's name it would hold there, and nobody of it chose that. An off goes on.
 */
function after(before: Choice & Choices, organizationId: string, change: SwitchChange, by: SwitchHand): Choices {
  const kept = (value: boolean | null, byKey: boolean | null): Chosen =>
    value === false || before.organizationId === organizationId ? { value, byKey } : { value: null, byKey: null };
  const enabled = changed(kept(before.enabled, before.enabledByKey), change.enabled, by, "automated input");
  const wake = changed(kept(before.wakeOnNotes, before.wakeOnNotesByKey), change.wakeOnNotes, by, "the wake on a note");
  return { enabled: enabled.value, enabledByKey: enabled.byKey, wakeOnNotes: wake.value, wakeOnNotesByKey: wake.byKey };
}

/** Refuses a change that asks for nothing, or for a wake where it closes the session. */
export function assertSwitchChange({ enabled, wakeOnNotes }: SwitchChange): void {
  if (enabled === undefined && wakeOnNotes === undefined) {
    throw new AppException("VALIDATION_FAILED", "Give enabled, wakeOnNotes or both", 400);
  }
  if (wakeOnNotes === true && enabled === false) {
    throw new AppException("VALIDATION_FAILED", "Notes can wake a session only while automated input is on for it", 400);
  }
}

const keyOf = (ref: SwitchRef): string => `${ref.hostId}:${ref.backend}:${ref.sessionKey}`;

/** Reads and writes what was chosen for sessions, over the organization's defaults. */
export class SessionSwitches {
  private readonly logger = new ProductLogger(SessionSwitches.name);

  constructor(
    private readonly choices: Repository<SessionAutomationChoice>,
    /** ⚠ Only to take rows away: an older program reads a row there as "allowed" (`session-automation.entity.ts`). */
    private readonly older: Repository<SessionAutomation>,
    private readonly settings: Pick<FleetSettingsService, "resolve">,
    private readonly now: () => number,
  ) {}

  /** ⚠ DEFAULTS THAT CANNOT BE READ ARE OFF: what nobody decided for is then closed. */
  async defaults(organizationId: string): Promise<SwitchDefaults> {
    try {
      return defaultsOf(await this.settings.resolve(organizationId));
    } catch (error: unknown) {
      this.logger.warn(`Read the session defaults failed, so undecided sessions are closed scope=${organizationId}: ${error instanceof Error ? error.name : "unknown"}`);
      return { enabled: false, wakeOnNotes: false };
    }
  }

  /** One session's switches; `settings` when the caller has the organization's already. */
  async of(organizationId: string, ref: SwitchRef, settings?: FleetSettings): Promise<SwitchState> {
    const [choice, defaults] = await Promise.all([
      this.choices.findOne({ where: { hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey } }),
      settings ? defaultsOf(settings) : this.defaults(organizationId),
    ]);
    return switchState(choice, defaults, organizationId);
  }

  /** The switches of every session of these hosts, in two reads however many sessions there are. */
  async ofHosts(organizationId: string, hostIds: readonly string[], settings?: FleetSettings): Promise<(ref: SwitchRef) => SwitchState> {
    const [rows, defaults] = await Promise.all([
      this.choices.find({ where: { hostId: In([...hostIds]) } }),
      settings ? defaultsOf(settings) : this.defaults(organizationId),
    ]);
    const chosen = new Map(rows.map((row) => [keyOf(row), row]));
    return (ref) => switchState(chosen.get(keyOf(ref)), defaults, organizationId);
  }

  /**
   * Stores what `caller` chose; a switch left out stays as it was chosen, or undecided. ⚠ AN OFF LEAVES THE OLDER TABLE
   * IN THE SAME TRANSACTION: stored here alone, an older program would open the session again.
   *
   * ⚠ WHAT IS WRITTEN DEPENDS ON THE ROW THERE IS, so it is read under its lock: two changes at once would each write over
   * a row they had not seen. SQLite has one writer, and no such lock. A change that is refused leaves nothing behind.
   */
  async choose(organizationId: string, ref: SwitchRef, change: SwitchChange, caller: SwitchCaller): Promise<void> {
    const session = { hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey };
    const decided = { decidedById: caller.id, decidedByName: caller.name, decidedAt: new Date(this.now()) };
    await this.choices.manager.transaction(async (manager) => {
      const older = manager.withRepository(this.older);
      if (change.enabled === false) await older.delete(session);
      if (change.wakeOnNotes === false) await older.update(session, { wakeOnNotes: false });
      const choices = manager.withRepository(this.choices);
      await choices.createQueryBuilder().insert().values({ ...session, organizationId, ...decided }).orIgnore().execute();
      const locks = manager.connection.options.type === "postgres";
      const before = await choices.findOneOrFail({ where: session, ...(locks ? { lock: { mode: "pessimistic_write" as const } } : {}) });
      await choices.update(session, { organizationId, ...after(before, organizationId, change, caller.by), ...decided });
    });
  }

  /**
   * The host's tmux sessions that are not `live` any more lose what was chosen for them: an on at once, an off once
   * `offsToo` (`OffLife`). Returns for how many sessions something changed.
   */
  async forgetEndedTmux(hostId: string, live: ReadonlySet<string>, offsToo: boolean): Promise<number> {
    const rows = await this.choices.find({ where: { hostId, backend: "tmux" } });
    const keeps = (row: SessionAutomationChoice): boolean =>
      !offsToo && (row.enabled === false || row.wakeOnNotes === false) && row.enabled !== true && row.wakeOnNotes !== true;
    const ended = rows.filter((row) => !live.has(row.sessionKey) && !keeps(row)).map((row) => row.sessionKey);
    if (ended.length === 0) return 0;
    const gone = { hostId, backend: "tmux" as const, sessionKey: In(ended) };
    await this.choices.manager.transaction(async (manager) => {
      await manager.withRepository(this.older).delete(gone);
      const choices = manager.withRepository(this.choices);
      if (offsToo) {
        await choices.delete(gone);
        return;
      }
      await choices.update({ ...gone, enabled: true }, { enabled: null, enabledByKey: null });
      await choices.update({ ...gone, wakeOnNotes: true }, { wakeOnNotes: null, wakeOnNotesByKey: null });
      await choices.delete({ ...gone, enabled: IsNull(), wakeOnNotes: IsNull() });
    });
    return ended.length;
  }
}

function defaultsOf(settings: FleetSettings): SwitchDefaults {
  return { enabled: settings.automatedInputDefault === true, wakeOnNotes: settings.wakeOnNotesDefault === true };
}
