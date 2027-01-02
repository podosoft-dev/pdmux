/**
 * A note's text as lines to draw, and the words in them that may be files. Notes are written by AI sessions as dense
 * lines, so each line is placed for itself: a list item's wraps and the lines indented under it start after its marker.
 *
 * ⚠ NOTHING IS ADDED, TAKEN AWAY OR READ AS MARKUP. Each line's `prefix` and `body`, joined with `\n`, are the text,
 * so selecting and copying gives it back.
 */
import { findPathCandidates, type PathCandidate } from "@pdmux/core";
import { FS_RESOLVE_CAPS } from "@pdmux/protocol";

export interface NoteLine {
  kind: "blank" | "item" | "indented" | "text";
  /** The leading spaces of an indented line, and a list item's marker with the space after it. */
  prefix: string;
  body: string;
  /** How far from the left the body starts, in em. */
  hang: number;
  /** The words of the body that may be files, in order; `start` and `end` count from the body's start. */
  paths: PathCandidate[];
}

const ITEM = /^([ \t]*)([-*•]|\d{1,3}[.)])([ \t]+)(?=\S)/u;
const INDENT = /^[ \t]+/u;
const SPACE_EM = 0.3;
const HANG_MAX_EM = 12;
/** A character that is not seen: what is shown may then not be what is asked for. */
const UNSEEN = /[\p{Cc}\p{Cf}]/u;
/** One that turns the reading direction reorders its whole line. */
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

const markerEm = (marker: string): number => (/\d/u.test(marker) ? marker.length * 0.55 + 0.35 : 1);
const columns = (space: string): number => [...space].reduce((sum, one) => sum + (one === "\t" ? 4 : 1), 0);

/** Every spelling of a candidate the host may be asked about; one too long would have the whole question refused. */
export const spellings = (candidate: PathCandidate): string[] =>
  [candidate.path, ...candidate.alternates].filter((path) => path.length <= FS_RESOLVE_CAPS.maxPathChars);

/**
 * Spellings asked about for one note. ⚠ A NOTE IS WRITTEN BY ANYBODY, and one of a few hundred characters can name
 * hundreds: what it asks is paid by the reader. Two dozen paths with the text after some of them glued on still fit.
 */
export const NOTE_PATHS_MAX = 40;

/** What is asked about for a note: each word with all of its spellings, from the top, as many as fit. */
export function askedPaths(lines: readonly NoteLine[]): string[] {
  const asked = new Set<string>();
  for (const candidate of lines.flatMap((line) => line.paths)) {
    const more = spellings(candidate).filter((path) => !asked.has(path));
    if (asked.size + more.length > NOTE_PATHS_MAX) break;
    for (const path of more) asked.add(path);
  }
  return [...asked];
}

/** Web addresses stay text, and so does a word that may show another path than it names. */
function pathsOf(body: string): PathCandidate[] {
  if (DIRECTION.test(body)) return [];
  return findPathCandidates(body).filter((one) => {
    const shown = body.slice(one.start, one.end);
    return !shown.includes("://") && !UNSEEN.test(shown) && spellings(one).length > 0;
  });
}

export function noteLines(text: string): NoteLine[] {
  /** The list items a further line may belong to, outermost first. */
  const open: { indent: number; hang: number }[] = [];
  /** Where the body of the item that holds a line indented this far starts. */
  const under = (indent: number): number => {
    while (open.length > 0 && open[open.length - 1]!.indent >= indent) open.pop();
    return open[open.length - 1]?.hang ?? indent * SPACE_EM;
  };
  return text.split("\n").map((line): NoteLine => {
    if (!line.trim()) return { kind: "blank", prefix: "", body: line, hang: 0, paths: [] };
    const item = ITEM.exec(line);
    if (item) {
      const indent = columns(item[1]!);
      const hang = Math.min(HANG_MAX_EM, under(indent) + markerEm(item[2]!));
      open.push({ indent, hang });
      const body = line.slice(item[0].length);
      return { kind: "item", prefix: item[0], body, hang, paths: pathsOf(body) };
    }
    const prefix = INDENT.exec(line)?.[0] ?? "";
    if (!prefix) open.length = 0;
    const hang = prefix ? Math.min(HANG_MAX_EM, under(columns(prefix))) : 0;
    const body = line.slice(prefix.length);
    return { kind: prefix ? "indented" : "text", prefix, body, hang, paths: pathsOf(body) };
  });
}
