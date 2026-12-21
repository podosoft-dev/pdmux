import { randomUUID } from "node:crypto";
import type { DataSource } from "typeorm";

import { KEPT_AS_CHOICE } from "./carried-choices";
import { SessionAutomation } from "./session-automation.entity";
import { SessionAutomationChoice } from "./session-automation-choice.entity";
import { SessionSwitches, type SwitchCaller, type SwitchChange } from "./session-switches";

/** What 0.27.0 left of a host's sessions: entries of its audit trail, and the sessions it had allowed. */

type Maker = "person" | "key" | "mcp";
/** One change as it was recorded: who, which switch, to what. */
type Change = [by: Maker, what: "input" | "wake", on: boolean];

export interface OlderEntry {
  id: string;
  action: string;
  actorId: string | null;
  actorName: string | null;
  targetType: string;
  targetId: string;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
}

/** `allowed`: the session's row there, with its wake. `after`: enabled, by a key, wake, by a key; null where there is no row. */
interface OlderSession {
  backend: "tmux" | "native";
  sessionKey: string;
  changes: Change[];
  allowed?: { wakeOnNotes: boolean };
  after: [enabled: boolean | null, byKey: boolean | null, wake: boolean | null, byKey: boolean | null] | null;
}

export const OLDER_NATIVE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

export const OLDER_SESSIONS: OlderSession[] = [
  { backend: "tmux", sessionKey: "$1", changes: [["person", "input", true], ["person", "input", false]], after: [false, false, null, null] },
  { backend: "native", sessionKey: OLDER_NATIVE, changes: [["key", "input", true], ["person", "input", false]], after: [false, false, null, null] },
  // Closed and allowed again: the row says so.
  { backend: "tmux", sessionKey: "$2", changes: [["person", "input", false], ["person", "input", true], ["person", "wake", true]], allowed: { wakeOnNotes: true }, after: [true, null, true, null] },
  { backend: "tmux", sessionKey: "$3", changes: [["person", "input", true], ["key", "input", false]], after: [false, true, null, null] },
  { backend: "tmux", sessionKey: "$4", changes: [["person", "input", true], ["mcp", "input", false]], after: [false, true, null, null] },
  // The wake alone was switched off in a session that is allowed, and in one that is not.
  { backend: "tmux", sessionKey: "$5", changes: [["person", "wake", true], ["person", "wake", false]], allowed: { wakeOnNotes: false }, after: [true, null, false, false] },
  { backend: "tmux", sessionKey: "$6", changes: [["person", "input", false], ["key", "wake", false]], after: [false, false, false, true] },
  // Never touched there: undecided, whatever the older program's own default was.
  { backend: "tmux", sessionKey: "$7", changes: [["person", "input", true]], allowed: { wakeOnNotes: false }, after: [true, null, null, null] },
  // Allowed over MCP after an off, and it ended since: its row is gone, and nobody closed it.
  { backend: "tmux", sessionKey: "$8", changes: [["person", "input", false], ["mcp", "input", true]], after: null },
  // Allowed again, with no entry of that: the row it has is the later word.
  { backend: "tmux", sessionKey: "$11", changes: [["person", "input", false]], allowed: { wakeOnNotes: false }, after: [true, null, null, null] },
  // Entries that name no session of a host.
  { backend: "other" as "tmux", sessionKey: "$9", changes: [["person", "input", false]], after: null },
  { backend: "tmux", sessionKey: "x".repeat(65), changes: [["person", "input", false]], after: null },
];

const ACTION = { input: ["session.automation.disable", "session.automation.enable"], wake: ["note.wake.disable", "note.wake.enable"] } as const;

function olderEntry(hostId: string, { backend, sessionKey }: Pick<OlderSession, "backend" | "sessionKey">, [by, what, on]: Change, createdAt: Date): OlderEntry {
  const session = { backend, sessionKey };
  return {
    id: randomUUID(), targetType: "host", targetId: hostId, actorId: "u1", createdAt,
    ...(by === "mcp"
      ? { action: "mcp.tool.session_automation_set", actorName: null, metadata: { via: "mcp", tier: "operate", ...session, [what === "input" ? "enabled" : "wakeOnNotes"]: on } }
      : { action: ACTION[what][on ? 1 : 0], actorName: "Pat", metadata: { ...session, ...(by === "key" ? { apiKey: { id: "k1", name: "ci" } } : {}) } }),
  };
}

/** The trail of `hostId`, one change a minute, with the same offs for a host that is gone and an entry without metadata. */
export function olderTrail(hostId: string, from: Date): OlderEntry[] {
  let minute = 0;
  const entry = (host: string, session: Pick<OlderSession, "backend" | "sessionKey">, change: Change): OlderEntry => {
    minute += 1;
    return olderEntry(host, session, change, new Date(from.getTime() + minute * 60_000));
  };
  const off: Change = ["person", "input", false];
  const tie = { backend: "tmux", sessionKey: "$10" } as const;
  const both = [entry(hostId, tie, off), entry(hostId, tie, ["person", "input", true])];
  return [
    ...OLDER_SESSIONS.flatMap((session) => session.changes.map((change) => entry(hostId, session, change))),
    entry(randomUUID(), { backend: "tmux", sessionKey: "$11" }, off),
    { ...entry(hostId, { backend: "tmux", sessionKey: "$12" }, off), metadata: null },
    // Two changes of one moment: the off counts.
    { ...both[0]!, createdAt: both[1]!.createdAt }, both[1]!,
  ];
}

/** Each session's row as it has to be after the upgrade, by its key. */
export const CARRIED = new Map<string, OlderSession["after"]>([
  ...OLDER_SESSIONS.filter(({ after }) => after !== null).map(({ sessionKey, after }) => [sessionKey, after] as const),
  ["$10", [false, false, null, null]],
]);

/** Puts entries into the audit trail, on either database. */
export async function addTrail(source: DataSource, rows: readonly OlderEntry[]): Promise<void> {
  const places = Array.from({ length: 8 }, (_, index) => source.driver.createParameter(`p${index}`, index)).join(", ");
  for (const row of rows) {
    await source.query(
      `INSERT INTO "audit_logs" ("id", "action", "actorId", "actorName", "targetType", "targetId", "metadata", "createdAt") VALUES (${places})`,
      [row.id, row.action, row.actorId, row.actorName, row.targetType, row.targetId, row.metadata && JSON.stringify(row.metadata), row.createdAt.toISOString()],
    );
  }
}

type Row = OlderSession["after"];

/**
 * One host's sessions switched by 0.27.0 and by this program in turn, each writing what it writes: the older one its own table
 * and the trail, this one its choices and the trail.
 */
export class SwitchedInTurn {
  private at: number;

  constructor(private readonly source: DataSource, private readonly host: { id: string; organizationId: string }, from: Date) {
    this.at = from.getTime();
  }

  private next(): Date {
    this.at += 1_000;
    return new Date(this.at);
  }

  private session(sessionKey: string): { hostId: string; backend: "tmux"; sessionKey: string } {
    return { hostId: this.host.id, backend: "tmux", sessionKey };
  }

  readonly older = {
    allow: async (sessionKey: string, by: Maker = "person"): Promise<void> => {
      const at = this.next();
      await this.source.getRepository(SessionAutomation).insert({ ...this.session(sessionKey), organizationId: this.host.organizationId, enabledById: "u1", enabledByName: "Pat", createdAt: at });
      await addTrail(this.source, [olderEntry(this.host.id, this.session(sessionKey), [by, "input", true], at)]);
    },
    close: async (sessionKey: string, by: Maker = "person"): Promise<void> => {
      await this.source.getRepository(SessionAutomation).delete(this.session(sessionKey));
      await addTrail(this.source, [olderEntry(this.host.id, this.session(sessionKey), [by, "input", false], this.next())]);
    },
    wake: async (sessionKey: string, on: boolean, by: Maker = "person"): Promise<void> => {
      await this.source.getRepository(SessionAutomation).update(this.session(sessionKey), { wakeOnNotes: on });
      await addTrail(this.source, [olderEntry(this.host.id, this.session(sessionKey), [by, "wake", on], this.next())]);
    },
  };

  /** A change on this program, with the entry it leaves. */
  async choose(sessionKey: string, change: SwitchChange): Promise<void> {
    const pat: SwitchCaller = { id: "u1", name: "Pat", by: "person" };
    const at = this.next();
    const switches = new SessionSwitches(this.source.getRepository(SessionAutomationChoice), this.source.getRepository(SessionAutomation), { resolve: async () => { throw new Error("not asked"); } }, () => at.getTime());
    await switches.choose(this.host.organizationId, this.session(sessionKey), change, pat, null);
    const what = change.enabled === undefined ? "wake" : "input";
    const entry = olderEntry(this.host.id, this.session(sessionKey), ["person", what, change.enabled ?? change.wakeOnNotes ?? false], this.next());
    await addTrail(this.source, [{ ...entry, metadata: { ...entry.metadata, ...KEPT_AS_CHOICE } }]);
  }

  /** The host reports every session but this one. */
  async end(sessionKey: string): Promise<void> {
    await this.source.getRepository(SessionAutomation).delete(this.session(sessionKey));
    await this.source.getRepository(SessionAutomationChoice).delete(this.session(sessionKey));
  }

  async rows(): Promise<Record<string, Row>> {
    const found = await this.source.getRepository(SessionAutomationChoice).find({ where: { hostId: this.host.id }, order: { sessionKey: "ASC" } });
    return Object.fromEntries(found.map((row) => [row.sessionKey, [row.enabled, row.enabledByKey, row.wakeOnNotes, row.wakeOnNotesByKey]]));
  }
}

const ON: Row = [true, null, null, null];
const OFF: Row = [false, false, null, null];

/**
 * The upgrade as it happens: the migration, then the older server for some minutes more, then this one (`start`); a restart; and the same
 * again after the older server was put back for a while. Answers what each step left, and what it has to be.
 */
export async function replacedInTurn(source: DataSource, host: { id: string; organizationId: string }, migrate: () => Promise<void>, start: () => Promise<void>): Promise<{ left: Record<string, Row>[]; expected: Record<string, Row>[] }> {
  const turn = new SwitchedInTurn(source, host, new Date("2026-12-10T00:00:00.000Z"));
  const { older } = turn;
  const left: Record<string, Row>[] = [];
  const step = async (work: () => Promise<void>): Promise<void> => {
    await work();
    left.push(await turn.rows());
  };
  for (const key of ["$1", "$2", "$3", "$6"]) await older.allow(key);
  await older.wake("$2", true);
  await step(migrate);
  await older.close("$1");
  await older.wake("$2", false, "key");
  // Allowed and closed again within the window: only the trail ever had it.
  await older.allow("$4", "mcp");
  await older.close("$4", "mcp");
  await older.allow("$5");
  // Closed there and allowed again: nobody closed it.
  await older.close("$6");
  await older.allow("$6");
  await step(start);
  // What this program changes since, and a session that ended: nothing of it is read back.
  await turn.choose("$1", { enabled: true });
  await turn.choose("$3", { enabled: false });
  await turn.end("$3");
  await turn.end("$4");
  await step(start);
  // Back on the older server, which knows nothing of `$1`, and forward again.
  await older.allow("$1");
  await older.close("$1");
  await older.close("$5", "key");
  await older.allow("$7");
  await step(start);
  const wakeOff: Row = [true, null, false, true];
  return {
    left,
    expected: [
      { $1: ON, $2: [true, null, true, null], $3: ON, $6: ON },
      { $1: OFF, $2: wakeOff, $3: ON, $4: [false, true, null, null], $5: ON, $6: ON },
      { $1: [true, false, null, null], $2: wakeOff, $5: ON, $6: ON },
      { $1: OFF, $2: wakeOff, $5: [false, true, null, null], $6: ON, $7: ON },
    ],
  };
}
