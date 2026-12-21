import { shown, type HostInReach, type PickCandidate } from "./pick-look";

/**
 * The `prefer` of a `session.pick`: the hosts a script, a model or the author wants tried first, by id or name.
 *
 * ⚠ IT IS TEXT FROM SOMEWHERE ELSE, AND IT ONLY SORTS. A name that is none of the step's candidates is said and left; nothing in it
 * can make a session one that may be taken.
 */

/** `unknown`: no host in the step's reach is called so. `ambiguous`: more than one is. `not-candidate`: it has no session to take now. */
export type PreferIgnoredReason = "unknown" | "ambiguous" | "not-candidate";

/** What became of it, in the step's output. A type, not an interface: it is kept as plain JSON. */
export type PreferOutput = {
  /** The hosts it put first, in its order. */
  used: { hostId: string; hostLabel: string }[];
  ignored: { name: string; reason: PreferIgnoredReason }[];
  /** How many more there were than are listed; left out when there were none. */
  usedMore?: number;
  ignoredMore?: number;
};

/** How many of each are written down. */
export const PREFER_LISTED = 10;

export interface Preference {
  /** The hosts to try first (`orderCandidates`). */
  hostIds: string[];
  /** What the step's output says of it; null when it named nothing. */
  said: PreferOutput | null;
}

/** Reads `text`, once filled in, against the hosts in the step's reach and the sessions it may take there. */
export function readPrefer(text: string, reach: readonly HostInReach[], candidates: readonly Pick<PickCandidate, "hostId">[]): Preference {
  const labels = new Map(reach.map(({ view }) => [view.id, view.label] as const));
  const byName = new Map<string, string[]>();
  for (const { view } of reach) byName.set(view.label, [...(byName.get(view.label) ?? []), view.id]);
  const idsOf = (name: string): readonly string[] => (labels.has(name) ? [name] : (byName.get(name) ?? []));

  const free = new Set(candidates.map(({ hostId }) => hostId));
  const used = new Set<string>();
  const ignored = new Map<string, PreferIgnoredReason>();
  for (const name of namesIn(text, (whole) => idsOf(whole).length > 0)) {
    const [hostId, ...others] = idsOf(name);
    if (hostId === undefined) ignored.set(name, "unknown");
    else if (others.length > 0) ignored.set(name, "ambiguous");
    else if (!free.has(hostId)) ignored.set(name, "not-candidate");
    else used.add(hostId);
  }
  if (used.size === 0 && ignored.size === 0) return { hostIds: [], said: null };
  return {
    hostIds: [...used],
    said: {
      used: [...used].slice(0, PREFER_LISTED).map((hostId) => ({ hostId, hostLabel: shown(labels.get(hostId) ?? hostId) })),
      ignored: [...ignored].slice(0, PREFER_LISTED).map(([name, reason]) => ({ name: shown(name), reason })),
      ...(used.size > PREFER_LISTED ? { usedMore: used.size - PREFER_LISTED } : {}),
      ...(ignored.size > PREFER_LISTED ? { ignoredMore: ignored.size - PREFER_LISTED } : {}),
    },
  };
}

/** The names in `text`: a JSON array's, else one a line or between commas. A line that is a host's whole name is not taken apart. */
function namesIn(text: string, known: (name: string) => boolean): string[] {
  const trimmed = text.trim();
  const listed = trimmed.startsWith("[") ? jsonList(trimmed) : null;
  const names = listed ?? trimmed.split(/[\r\n]+/).flatMap((line) => (known(line.trim()) ? [line] : line.split(",")));
  return names.map((name) => name.trim()).filter((name) => name !== "");
}

function jsonList(text: string): string[] | null {
  try {
    const list: unknown = JSON.parse(text);
    return Array.isArray(list) ? list.map((item) => (typeof item === "string" ? item : JSON.stringify(item))) : null;
  } catch {
    return null;
  }
}
