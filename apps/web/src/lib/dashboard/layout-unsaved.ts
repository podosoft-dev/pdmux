/**
 * A layout edit the page had not saved when it closed, kept for the next load.
 *
 * The save waits 0.7 s for a gesture to end; a reload inside that wait used to lose the edit.
 * `pagehide` keeps the edit with the layout it was made on, and the next load of the same layout
 * by the same person puts it on top of what the server has then (`rebaseLayout`). A record is
 * used once, and one older than a day is dropped: by then the person has moved on.
 */
import type { TerminalLayout } from "@pdmux/core";
import type { LayoutStorage } from "./layout-store";

export const UNSAVED_LAYOUT_KEY = "pdmux.layout.unsaved.v1";
const UNSAVED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface UnsavedLayout {
  userId: string;
  name: string;
  base: TerminalLayout;
  edit: TerminalLayout;
  at: number;
}

type Storage = (LayoutStorage & { removeItem?: (key: string) => void }) | null | undefined;

export function keepUnsavedLayout(storage: Storage, record: UnsavedLayout): void {
  try {
    storage?.setItem(UNSAVED_LAYOUT_KEY, JSON.stringify(record));
  } catch {
    // Storage full or refused: the save started at the same moment is the only copy.
  }
}

export function forgetUnsavedLayout(storage: Storage): void {
  try {
    storage?.removeItem?.(UNSAVED_LAYOUT_KEY);
  } catch {
    // Nothing to forget.
  }
}

/** The record for this person and layout, taken out of storage; null when there is none or it is not theirs. */
export function takeUnsavedLayout(storage: Storage, userId: string, name: string, now = Date.now()): UnsavedLayout | null {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(UNSAVED_LAYOUT_KEY) ?? null;
  } catch {
    return null;
  }
  if (!raw) return null;
  forgetUnsavedLayout(storage);
  try {
    const record = JSON.parse(raw) as Partial<UnsavedLayout>;
    const fits = record.userId === userId && record.name === name && typeof record.at === "number" && now - record.at < UNSAVED_MAX_AGE_MS;
    if (!fits || !record.base || !record.edit || !Array.isArray(record.base.slots) || !Array.isArray(record.edit.slots)) return null;
    return record as UnsavedLayout;
  } catch {
    return null;
  }
}
