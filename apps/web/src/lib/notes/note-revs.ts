/**
 * Which of the notes shown changed, from what the server says of each in 16 characters (`revs`, `docs/SESSION-NOTES.md`
 * §6): 6 that name the note, 5 of what it says and whether it was read, 5 of its two ends. Pure: `NoteThread` reads.
 */
import type { Note } from "./types";

const LENGTH = 16;
const NAME = 6;
const ENDS = 11;

/** What the server has now, by note. */
export type Revs = ReadonlyMap<string, string>;

const nameOf = (rev: string): string => rev.slice(0, NAME);
const endsOf = (rev: string): string => rev.slice(ENDS);

export function revsOf(...lists: readonly string[]): Revs {
  const revs = new Map<string, string>();
  for (const list of lists) for (let at = 0; at < list.length; at += LENGTH) revs.set(list.slice(at, at + NAME), list.slice(at, at + LENGTH));
  return revs;
}

/**
 * The notes the server still has, with their ends as they are now where a note of the same ends was read (`read`).
 * ⚠ A SESSION THAT ENDS CHANGES EVERY NOTE OF IT AT ONCE: one of them read again tells of all.
 */
export function followed<T extends Note>(notes: readonly T[], revs: Revs, read: readonly Note[]): T[] {
  const ends = new Map(read.flatMap((note) => (note.rev ? [[endsOf(note.rev), note] as const] : [])));
  return notes.flatMap((note) => {
    const [had, has] = [note.rev ?? "", revs.get(nameOf(note.rev ?? ""))];
    if (!has) return [];
    const like = endsOf(had) === endsOf(has) ? undefined : ends.get(endsOf(has));
    return [like ? { ...note, from: like.from, to: like.to, rev: had.slice(0, ENDS) + endsOf(has) } : note];
  });
}

/** What has to be read again, in the order given: each note that changed, and one of those whose ends changed alike. */
export function changed<T extends Note>(notes: readonly T[], revs: Revs): T[] {
  const ends = new Set<string>();
  return notes.filter((note) => {
    const [had, has] = [note.rev ?? "", revs.get(nameOf(note.rev ?? ""))];
    if (!has || has === had) return false;
    if (endsOf(has) !== endsOf(had)) {
      const alike = endsOf(had) + endsOf(has);
      if (!ends.has(alike)) {
        ends.add(alike);
        return true;
      }
    }
    return has.slice(0, ENDS) !== had.slice(0, ENDS);
  });
}
