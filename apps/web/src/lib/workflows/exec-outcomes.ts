/**
 * A command's outcomes as the panel edits them (`host.exec`'s `outcomes`). The shapes, bounds and
 * checks are `@pdmux/core`'s (`workflow-exec.ts` and the parser); this only turns what a person
 * types into the record the parser reads, and files the parser's problems under the row they name.
 * A box the parser would refuse keeps what was typed (a word where a code goes), so the problem is
 * shown under the box and nothing typed is thrown away.
 */
import { EXEC_OUTCOMES_MAX, type WorkflowIssue } from "@pdmux/core";

export type OutcomeRow = Record<string, unknown>;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function outcomeRowsOf(value: unknown): OutcomeRow[] {
  return Array.isArray(value) ? value.map((row) => record(row)) : [];
}

/** A new outcome: the first `outcomeN` not taken, saying nothing about when yet (the parser asks for it). */
export function newOutcome(rows: readonly OutcomeRow[]): OutcomeRow {
  const taken = new Set(rows.map((row) => row.name));
  let n = rows.length + 1;
  while (taken.has(`outcome${n}`)) n++;
  return { name: `outcome${n}`, when: {} };
}

export function canAddOutcome(rows: readonly OutcomeRow[]): boolean {
  return rows.length < EXEC_OUTCOMES_MAX;
}

/** The exit codes of a row as the box shows them: `2, 3`. */
export function exitText(row: OutcomeRow): string {
  const exit = record(row.when).exit;
  if (exit === undefined) return "";
  return (Array.isArray(exit) ? exit : [exit]).map(String).join(", ");
}

/** What was typed in the exit box as the record keeps it: a number, a list, or nothing; a word stays a word for the parser to refuse. */
export function exitFromText(text: string): number | Array<number | string> | undefined {
  const parts = text.split(/[,\s]+/).filter((part) => part !== "");
  if (parts.length === 0) return undefined;
  const items = parts.map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  return items.length === 1 && typeof items[0] === "number" ? items[0] : items;
}

/** A row with one part of its `when` changed; an empty part is removed, and `when` stays an object. */
export function withWhen(row: OutcomeRow, part: "exit" | "match", value: unknown): OutcomeRow {
  const when = { ...record(row.when) };
  if (value === undefined || value === "") delete when[part];
  else when[part] = value;
  return { ...row, when };
}

/** A row with its values replaced; none at all removes `set`. */
export function withValues(row: OutcomeRow, entries: ReadonlyArray<readonly [string, string]>): OutcomeRow {
  const next = { ...row };
  if (entries.length === 0) delete next.set;
  else next.set = Object.fromEntries(entries);
  return next;
}

export function valueEntries(row: OutcomeRow): Array<[string, string]> {
  return Object.entries(record(row.set)).map(([key, text]) => [key, typeof text === "string" ? text : String(text)]);
}

/** A name for a new value: `valueN`, not already taken. */
export function newValueName(entries: ReadonlyArray<readonly [string, string]>): string {
  const taken = new Set(entries.map(([key]) => key));
  let n = entries.length + 1;
  while (taken.has(`value${n}`)) n++;
  return `value${n}`;
}

/** The rows with row `index` moved by `delta` places, or the same list when it cannot move. */
export function moved<T>(rows: readonly T[], index: number, delta: -1 | 1): T[] {
  const to = index + delta;
  if (to < 0 || to >= rows.length) return [...rows];
  const next = [...rows];
  const [row] = next.splice(index, 1);
  next.splice(to, 0, row as T);
  return next;
}

/** The problems the parser filed under outcome `index`, by the part they sit on (`name`, `exit`, `match`, `when`, `set`, `set.<value>`, or `null` for the row). */
export function outcomeIssues(issues: readonly Pick<WorkflowIssue, "code" | "path">[], index: number): Array<{ part: string | null; code: string }> {
  const at = `.config.outcomes[${index}]`;
  return issues.flatMap((issue): Array<{ part: string | null; code: string }> => {
    const start = issue.path.indexOf(at);
    if (start < 0) return [];
    const rest = issue.path.slice(start + at.length);
    if (rest === "") return [{ part: null, code: issue.code }];
    const part = rest.slice(1).replace(/^when\.(exit|match)$/, "$1");
    return [{ part, code: issue.code }];
  });
}

/** Whether a problem is about the list of outcomes as a whole, not one of them. */
export function isOutcomeListIssue(issue: Pick<WorkflowIssue, "path">): boolean {
  return /\.config\.outcomes$/.test(issue.path);
}
