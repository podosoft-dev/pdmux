import type { HistoryFilters, HistorySession } from "./types";

export type EndField = "fromHost" | "fromSession" | "toHost" | "toSession";

interface Choice {
  value: string;
  label: string;
}

/** Use stable numbering for namesakes, without exposing internal ids in the menu. */
function choices(names: Map<string, string>): Choice[] {
  const counts = new Map<string, number>();
  for (const label of names.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
  const seen = new Map<string, number>();
  return Array.from(names, ([value, label]) => ({ value, label }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value))
    .map(({ value, label }) => {
      if (counts.get(label) === 1) return { value, label };
      const n = (seen.get(label) ?? 0) + 1;
      seen.set(label, n);
      return { value, label: `${label} (${n})` };
    });
}

/** Only the host on this side narrows the sessions. Removed hosts have no host filter. */
export function endChoices(
  ends: HistorySession[], host: string | undefined, ended: string, time: (at: string) => string,
): { hosts: Choice[]; sessions: Choice[] } {
  const labels = new Map<string, string>();
  for (const end of ends) {
    if (end.hostId && end.hostLabel) labels.set(end.hostId, end.hostLabel);
  }
  const hosts = choices(labels);
  const names = new Map(hosts.map(({ value, label }) => [value, label]));
  const sessions = new Map<string, string>();
  for (const end of ends) {
    if (host && host !== end.hostId) continue;
    const parts = [end.name];
    const hostName = end.hostId && names.get(end.hostId);
    if (!host && hostName) parts.push(hostName);
    if (end.ended) parts.push(end.endedAt ? `${ended} ${time(end.endedAt)}` : ended);
    sessions.set(end.key, parts.join(" · "));
  }
  return { hosts, sessions: choices(sessions) };
}

export function changeEnd(
  filters: HistoryFilters, field: EndField, value: string | undefined, ends: HistorySession[],
): HistoryFilters {
  const next = { ...filters };
  if (value === undefined) delete next[field];
  else next[field] = value;
  if (value && (field === "fromHost" || field === "toHost")) {
    const session = field === "fromHost" ? "fromSession" : "toSession";
    if (!ends.some((end) => end.hostId === value && end.key === next[session])) delete next[session];
  }
  return next;
}
