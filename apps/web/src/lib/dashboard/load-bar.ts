/** A load bar's fill: the status colour once it is hot, the foreground's muted tone otherwise. */
export function barTone(pct: number | null | undefined): string {
  if (pct == null) return "bg-transparent";
  if (pct >= 90) return "bg-status-danger";
  if (pct >= 75) return "bg-status-warning";
  return "bg-muted-foreground";
}

/** A load as words: the rounded percent, or a dash when the host did not say. */
export const pctWords = (pct: number | null | undefined): string => (pct == null ? "—" : `${Math.round(pct)}%`);
