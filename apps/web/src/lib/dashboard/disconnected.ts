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
