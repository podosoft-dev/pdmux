/**
 * How long a host has been gone, for the list's quiet "disconnected 2h". Minutes under an hour,
 * hours under two days, then days; null when the host has never reported (`lastSeenAt` empty or
 * unreadable), which the list says as "never connected".
 */
export function disconnectedFor(lastSeenAt: string | null | undefined, now: number): { unit: "minute" | "hour" | "day"; value: number } | null {
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN;
  if (!Number.isFinite(seen)) return null;
  const minutes = Math.max(0, Math.floor((now - seen) / 60_000));
  if (minutes < 60) return { unit: "minute", value: Math.max(1, minutes) };
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return { unit: "hour", value: hours };
  return { unit: "day", value: Math.floor(hours / 24) };
}

/** The catalogue's words for `disconnectedWords`: templates with `{age}` and `{n}`. */
export interface DisconnectedCopy {
  disconnected: string;
  never: string;
  days: string;
  hours: string;
  minutes: string;
}

/**
 * The same words in two parts, for a row that may have room for only one: how long, and what it is
 * how long of ("disconnected"). `age` is empty for a host that never connected.
 */
export function disconnectedParts(lastSeenAt: string | null | undefined, now: number, copy: DisconnectedCopy): { word: string; age: string } {
  const gone = disconnectedFor(lastSeenAt, now);
  if (!gone) return { word: copy.never, age: "" };
  const template = gone.unit === "day" ? copy.days : gone.unit === "hour" ? copy.hours : copy.minutes;
  return { word: copy.disconnected.replace("{age}", "").trim(), age: template.replace("{n}", String(gone.value)) };
}

/** "disconnected 2h" or "never connected", the same words wherever a host that stopped answering is named. */
export function disconnectedWords(lastSeenAt: string | null | undefined, now: number, copy: DisconnectedCopy): string {
  const { word, age } = disconnectedParts(lastSeenAt, now, copy);
  return age ? copy.disconnected.replace("{age}", age) : word;
}

/** "5m ago": how long since a moment (an approval asked, a run started), in the same units. */
export function agoWords(at: string | null | undefined, now: number, copy: Omit<DisconnectedCopy, "disconnected" | "never"> & { ago: string; justNow: string }): string {
  const since = disconnectedFor(at, now);
  if (!since) return "";
  if (since.unit === "minute" && now - Date.parse(at ?? "") < 60_000) return copy.justNow;
  const template = since.unit === "day" ? copy.days : since.unit === "hour" ? copy.hours : copy.minutes;
  return copy.ago.replace("{age}", template.replace("{n}", String(since.value)));
}
