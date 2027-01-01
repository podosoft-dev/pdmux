/**
 * A layout edit the page could not be sure was saved, kept for the next load of that layout.
 *
 * The save waits 0.7 s for a gesture to end; a reload inside that wait used to lose the edit.
 * `pagehide` keeps the edit with the layout and revision it was made on, and whether a save of it
 * left the page. A save refused or failed after the screen moved to another layout is kept the
 * same way instead of being dropped without a word. The next load of the layout by the same
 * person decides with the server's layout (`settleUnsaved`): a save that landed is done, and a pane
 * another screen closed since stays closed; an edit that did not land goes on top (`rebaseLayout`).
 *
 * ⚠ ONE KEY PER PERSON, LAYOUT AND PAGE. With one key for the browser, two tabs closing together
 * kept only the second edit, and the next person signing in on the browser read and deleted the
 * first one's record. A load reads only its own person's keys, takes that layout's records, and
 * drops that person's records older than a day; a person keeps at most `UNSAVED_PER_PERSON_MAX`.
 * Blocked or full storage costs the record, never an error.
 */
import { layoutSaveLanded, readLayoutSaves, sameArrangement, type TerminalLayout } from "@pdmux/core";
import type { LayoutStorage } from "./layout-store";
import type { LayoutSet } from "./types";

export const UNSAVED_LAYOUT_PREFIX = "pdmux.layout.unsaved.v2/";
/** The key of the first version (one per browser): removed when seen, never read. */
const UNSAVED_LAYOUT_KEY_V1 = "pdmux.layout.unsaved.v1";
export const UNSAVED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const UNSAVED_PER_PERSON_MAX = 8;

export interface UnsavedLayout {
  userId: string;
  /** The layout's name. */
  name: string;
  /** The set of layouts the edit was made on (the desktop app's); absent from a server, and in older records. */
  set?: LayoutSet;
  /** The page that kept it (`ShellState.writer`): two tabs closing together keep two records. */
  page: string;
  /** The layout and revision the edit was made on. */
  base: TerminalLayout;
  revision: number | null;
  edit: TerminalLayout;
  /** A save of `edit` on `revision` left the page, so it may have landed. */
  sent: boolean;
  /**
   * A save of this edit was refused (`LAYOUT_REVISION_CHANGED`): it never landed, and the next load
   * puts it on top however many writes followed. Absent in records of the first v2 pages.
   */
  refused?: boolean;
  at: number;
}

export type UnsavedStorage =
  | (LayoutStorage & { removeItem?: (key: string) => void; key?: (index: number) => string | null; readonly length?: number })
  | null
  | undefined;

const enc = encodeURIComponent;
const personPrefix = (userId: string): string => `${UNSAVED_LAYOUT_PREFIX}${enc(userId)}/`;
export const unsavedKey = (userId: string, name: string, page: string): string => `${personPrefix(userId)}${enc(name)}/${enc(page)}`;

function remove(storage: UnsavedStorage, key: string): void {
  try {
    storage?.removeItem?.(key);
  } catch {
    // Nothing to remove, or storage refused: the age limit drops it on a later load.
  }
}

/** This person's keys, and only theirs: another person's record is never read. */
function personKeys(storage: UnsavedStorage, userId: string): string[] {
  const prefix = personPrefix(userId);
  const out: string[] = [];
  try {
    const count = storage?.length ?? 0;
    for (let index = 0; index < count; index += 1) {
      const key = storage?.key?.(index);
      if (key?.startsWith(prefix)) out.push(key);
    }
  } catch {
    return [];
  }
  return out;
}

function parse(raw: string | null): UnsavedLayout | null {
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as Partial<UnsavedLayout>;
    const fits =
      typeof record.userId === "string" &&
      typeof record.name === "string" &&
      typeof record.at === "number" &&
      typeof record.sent === "boolean" &&
      (record.refused === undefined || typeof record.refused === "boolean") &&
      (record.revision === null || typeof record.revision === "number") &&
      Array.isArray(record.base?.slots) &&
      Array.isArray(record.edit?.slots);
    return fits ? (record as UnsavedLayout) : null;
  } catch {
    return null;
  }
}

function read(storage: UnsavedStorage, key: string): UnsavedLayout | null {
  try {
    return parse(storage?.getItem(key) ?? null);
  } catch {
    return null;
  }
}

/** Drop this person's records past the age limit, then the oldest past the count limit, leaving room for `room` more. */
function prune(storage: UnsavedStorage, userId: string, now: number, room: number): void {
  remove(storage, UNSAVED_LAYOUT_KEY_V1);
  const live: Array<{ key: string; at: number }> = [];
  for (const key of personKeys(storage, userId)) {
    const record = read(storage, key);
    if (!record || record.userId !== userId || now - record.at >= UNSAVED_MAX_AGE_MS || record.at > now + UNSAVED_MAX_AGE_MS) remove(storage, key);
    else live.push({ key, at: record.at });
  }
  live.sort((a, b) => a.at - b.at);
  for (const { key } of live.slice(0, Math.max(0, live.length - (UNSAVED_PER_PERSON_MAX - room)))) remove(storage, key);
}

export function keepUnsavedLayout(storage: UnsavedStorage, record: UnsavedLayout): void {
  const key = unsavedKey(record.userId, record.name, record.page);
  const body = JSON.stringify(record);
  remove(storage, key);
  prune(storage, record.userId, record.at, 1);
  try {
    storage?.setItem(key, body);
  } catch {
    // Full or refused. Make room among this person's own records once; otherwise the save that
    // left at the same moment is the only copy.
    for (const old of personKeys(storage, record.userId)) remove(storage, old);
    try {
      storage?.setItem(key, body);
    } catch {
      // Still refused: give up without an error.
    }
  }
}

/**
 * A save of this page's edit was refused while the page still runs (it came back from the
 * back-forward cache, or the answer arrived before it closed): the record this page kept for
 * `name` is rewritten as refused, with the edit as now put on top of the layout the refusal brought.
 * ⚠ Only a record that is there: a page with nothing kept saves again itself, and keeps at close.
 */
export function markUnsavedRefused(
  storage: UnsavedStorage,
  userId: string,
  page: string,
  next: { name: string; base: TerminalLayout; revision: number | null; edit: TerminalLayout },
  now = Date.now(),
): void {
  const record = read(storage, unsavedKey(userId, next.name, page));
  if (!record || record.userId !== userId) return;
  keepUnsavedLayout(storage, { ...record, base: next.base, revision: next.revision, edit: next.edit, refused: true, at: now });
}

export function forgetUnsavedLayout(storage: UnsavedStorage, userId: string, name: string, page: string): void {
  remove(storage, unsavedKey(userId, name, page));
}

/** Whether a record belongs to the set on screen; a record from before sets were named is the account's. */
const ofSet = (record: UnsavedLayout, set: LayoutSet | undefined): boolean => (record.set ?? "account") === (set ?? "account");

/** Drop this person's records of the other set: the screen moved to `set` and they must not be written into it. */
export function dropUnsavedLayouts(storage: UnsavedStorage, userId: string, set: LayoutSet | undefined): void {
  for (const key of personKeys(storage, userId)) {
    const record = read(storage, key);
    if (record && !ofSet(record, set)) remove(storage, key);
  }
}

/**
 * This person's records for `name`, oldest first, taken out of storage; their old records are dropped
 * on the way, and so are records of `name` made on the other set (both sets use the same names).
 */
export function takeUnsavedLayouts(storage: UnsavedStorage, userId: string, name: string, now = Date.now(), set?: LayoutSet): UnsavedLayout[] {
  prune(storage, userId, now, 0);
  const prefix = `${personPrefix(userId)}${enc(name)}/`;
  const out: UnsavedLayout[] = [];
  for (const key of personKeys(storage, userId)) {
    if (!key.startsWith(prefix)) continue;
    const record = read(storage, key);
    remove(storage, key);
    if (record && record.userId === userId && record.name === name && ofSet(record, set)) out.push(record);
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * What a kept edit means against the layout the server has now: `landed` (nothing to do) or
 * `apply` (put it on top).
 *
 * The row's list of the saves that landed on it (`stored`, the payload as read; `readLayoutSaves`)
 * answers first: the page and the revision of this save are on it or not. ⚠ The count below alone
 * is wrong once a rename or a default change moved the revision too: a save that never arrived,
 * then a rename and a default change, read as "landed, then one more write", and the edit was gone.
 *
 * Without that list (or one that no longer reaches back so far), a save names the revision it was
 * made on and moves the row exactly one on, so:
 * - refused (the page saw the refusal and wrote it into the record): it did not land, however
 *   many writes followed;
 * - not sent, or the server is still on that revision: it did not land;
 * - the server is one on and shows the edit's arrangement: it landed;
 * - one on with another arrangement: another write took that revision and the save was refused;
 * - further on: it landed and later writes followed. ⚠ A pane another screen closed since is
 *   therefore not opened again. What this cannot tell is a refusal no page saw (the page was gone
 *   before the answer came back) followed by two more writes: the screen then shows what the
 *   server has. A refusal a page saw is in the record (`refused`) and goes on top.
 */
export function settleUnsaved(record: UnsavedLayout, server: TerminalLayout, revision: number | null, stored?: unknown): "landed" | "apply" {
  if (!record.sent || record.refused === true) return "apply";
  if (record.revision === null || revision === null) return sameArrangement(server, record.edit) ? "landed" : "apply";
  const landed = stored === undefined ? null : layoutSaveLanded(readLayoutSaves(stored), record.page, record.revision);
  if (landed !== null) return landed ? "landed" : "apply";
  if (revision <= record.revision) return "apply";
  if (revision === record.revision + 1) return sameArrangement(server, record.edit) ? "landed" : "apply";
  return "landed";
}
