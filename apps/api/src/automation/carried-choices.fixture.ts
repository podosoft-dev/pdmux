import { randomUUID } from "node:crypto";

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
  // Entries that name no session of a host.
  { backend: "other" as "tmux", sessionKey: "$9", changes: [["person", "input", false]], after: null },
  { backend: "tmux", sessionKey: "x".repeat(65), changes: [["person", "input", false]], after: null },
];

const ACTION = { input: ["session.automation.disable", "session.automation.enable"], wake: ["note.wake.disable", "note.wake.enable"] } as const;

/** The trail of `hostId`, one change a minute, with the same offs for a host that is gone and an entry without metadata. */
export function olderTrail(hostId: string, from: Date): OlderEntry[] {
  let minute = 0;
  const entry = (host: string, { backend, sessionKey }: Pick<OlderSession, "backend" | "sessionKey">, [by, what, on]: Change): OlderEntry => {
    minute += 1;
    const session = { backend, sessionKey };
    return {
      id: randomUUID(), targetType: "host", targetId: host, actorId: "u1", createdAt: new Date(from.getTime() + minute * 60_000),
      ...(by === "mcp"
        ? { action: "mcp.tool.session_automation_set", actorName: null, metadata: { via: "mcp", tier: "operate", ...session, enabled: on } }
        : { action: ACTION[what][on ? 1 : 0], actorName: "Pat", metadata: { ...session, ...(by === "key" ? { apiKey: { id: "k1", name: "ci" } } : {}) } }),
    };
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
