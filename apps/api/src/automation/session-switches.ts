import { In, IsNull, type FindOperator, type Repository } from "typeorm";

import { AppException } from "../common/app-exception";
import type { FleetSettings } from "../fleet/fleet-settings";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import { ProductLogger } from "../logging/product-logger";
import type { TmuxEnd } from "./off-life";
import { anotherSession } from "./same-session";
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
   *
   * `sessionCreatedAt`: when tmux made the session, as the host's last report says (`creationTime`); null for a native one, whose
   * choice outlives its shell. What was chosen for an earlier one with the same number is not this one's: a person's off of
   * that one refuses nobody here.
   */
  async choose(organizationId: string, ref: SwitchRef, change: SwitchChange, caller: SwitchCaller, sessionCreatedAt: number | null): Promise<void> {
    const session = { hostId: ref.hostId, backend: ref.backend, sessionKey: ref.sessionKey };
    const decided = { decidedById: caller.id, decidedByName: caller.name, decidedAt: new Date(this.now()) };
    await this.choices.manager.transaction(async (manager) => {
      const older = manager.withRepository(this.older);
      if (change.enabled === false) await older.delete(session);
      if (change.wakeOnNotes === false) await older.update(session, { wakeOnNotes: false });
      const choices = manager.withRepository(this.choices);
      await choices.createQueryBuilder().insert().values({ ...session, organizationId, ...decided }).orIgnore().execute();
      const locks = manager.connection.options.type === "postgres";
      const found = await choices.findOneOrFail({ where: session, ...(locks ? { lock: { mode: "pessimistic_write" as const } } : {}) });
      const replaced = anotherSession(found.sessionCreatedAt, sessionCreatedAt);
      if (replaced) await older.delete(session);
      const before = replaced ? { organizationId, enabled: null, enabledByKey: null, wakeOnNotes: null, wakeOnNotesByKey: null } : found;
      await choices.update(session, { organizationId, sessionCreatedAt, ...after(before, organizationId, change, caller.by), ...decided });
    });
  }

  /**
   * What was chosen for the host's tmux sessions that ended goes. `live` is what its report lists, with when tmux made each
   * (`creationTime`); `end` says what the report proves of the rest (`OffLife`).
   *
   * - The number is another session's now: both switches, whatever was chosen.
   * - It is not listed: an on at once, an off once it is proven that the session ended, or after a day where nothing says when
   *   it was made. An off with the time waits for the proof: a new session with the number shows another one.
   * - It is listed, and the choice was made before the host said when tmux made it: the choice gets the time.
   *
   * Returns for how many sessions something that was chosen is gone.
   */
  async forgetEndedTmux(hostId: string, live: ReadonlyMap<string, number | null>, end: TmuxEnd): Promise<number> {
    const rows = await this.choices.find({ where: { hostId, backend: "tmux" } });
    const tmux = { hostId, backend: "tmux" as const };
    for (const { sessionKey, sessionCreatedAt } of rows) {
      const createdAt = live.get(sessionKey) ?? null;
      if (sessionCreatedAt === null && createdAt !== null) await this.choices.update({ ...tmux, sessionKey, sessionCreatedAt: IsNull() }, { sessionCreatedAt: createdAt });
    }
    const replaced = rows.filter((row) => anotherSession(row.sessionCreatedAt, live.get(row.sessionKey)));
    const unlisted = rows.filter((row) => !live.has(row.sessionKey));
    const ended = unlisted.filter((row) => end === "read" || (end === "long" && row.sessionCreatedAt === null));
    // The offs stay. A row with nothing else has nothing to lose.
    const ons = unlisted.filter((row) => !ended.includes(row) && (row.enabled === true || row.wakeOnNotes === true || (row.enabled === null && row.wakeOnNotes === null)));
    if (replaced.length + ended.length + ons.length === 0) return 0;
    const keys = (of: readonly SessionAutomationChoice[]): typeof tmux & { sessionKey: FindOperator<string> } => ({ ...tmux, sessionKey: In(of.map((row) => row.sessionKey)) });
    await this.choices.manager.transaction(async (manager) => {
      await manager.withRepository(this.older).delete(keys([...replaced, ...ended, ...ons]));
      const choices = manager.withRepository(this.choices);
      // ⚠ WITH THE TIME IT WAS READ WITH: somebody may have chosen for the new session since.
      for (const { sessionKey, sessionCreatedAt } of replaced) if (sessionCreatedAt !== null) await choices.delete({ ...tmux, sessionKey, sessionCreatedAt });
      if (ended.length > 0) await choices.delete(keys(ended));
      if (ons.length === 0) return;
      await choices.update({ ...keys(ons), enabled: true }, { enabled: null, enabledByKey: null });
      await choices.update({ ...keys(ons), wakeOnNotes: true }, { wakeOnNotes: null, wakeOnNotesByKey: null });
      await choices.delete({ ...keys(ons), enabled: IsNull(), wakeOnNotes: IsNull() });
    });
    return replaced.length + ended.length + ons.length;
  }
}

function defaultsOf(settings: FleetSettings): SwitchDefaults {
  return { enabled: settings.automatedInputDefault === true, wakeOnNotes: settings.wakeOnNotesDefault === true };
}
