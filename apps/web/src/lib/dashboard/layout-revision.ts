/**
 * Saving a layout on the revision it was made on, and putting this screen's edit on top of a
 * newer layout when another screen saved first.
 *
 * Before this the save carried the whole layout and no revision: an edit still waiting for its
 * debounce (0.7 s), made while the server was away, or pending when the page closed, was stored
 * whole over a pane another screen had just added, and that pane was gone on every screen.
 *
 * Now each save names the row's revision this screen last read or wrote. When the server has a
 * newer one it refuses (`LAYOUT_REVISION_CHANGED`) and answers with that layout; this saver puts
 * the screen's edit on top (`rebaseLayout`), shows the result and saves again. A screen with no
 * unsaved edit never writes for a change it took in, so two screens do not answer each other.
 */
import { rebaseLayout, type TerminalLayout } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import type { LayoutSet, LayoutView } from "./types";

/** Saves in a row that may be refused before this screen stops and waits for the next change or read. */
export const LAYOUT_SAVE_TRIES = 4;

export interface RevisionSaverOptions {
  /** PUT the layout; `baseRevision` null stores without a compare (a row this screen read without a revision: none yet). */
  save: (name: string, layout: TerminalLayout, baseRevision: number | null, set?: LayoutSet) => Promise<Pick<LayoutView, "revision">>;
  /** The set of layouts this screen read (`PrefsView.layoutSet`); a save, its retry and its kept record name it. */
  layoutSet?: () => LayoutSet | undefined;
  /** A save was refused because that set is no longer the current one: the edit is dropped and this reads again. */
  setChanged?: () => void;
  /** The layout name and the layout this screen shows now. */
  name: () => string;
  current: () => TerminalLayout;
  /** Show the layout after this screen's edit was put on top of a newer one. */
  show: (layout: TerminalLayout) => void;
  /** A refused save's layout as this screen would show it (`adoptedLayout` plus host cards). */
  remote: (payload: unknown) => TerminalLayout;
  /** Any failure but a refusal: the edit stays unsaved and is saved on the next read or change. */
  onError?: (cause: unknown) => void;
  /** Called after a save made while a change notice came in: the layout is read again. */
  reread?: () => void;
  /** A save of layout `name` was stored: what a closed page left unsaved is no longer needed. */
  onSaved?: (name: string) => void;
  /**
   * A save that left before the screen moved to another layout was refused again or failed: the
   * edit is kept for the next load of that layout (`layout-unsaved.ts`) instead of being dropped.
   */
  keep?: (record: { name: string; base: TerminalLayout; revision: number | null; edit: TerminalLayout; sent: boolean; refused?: boolean; set?: LayoutSet }) => void;
  /**
   * A save of layout `name` was refused while this page runs: a record this page kept at close
   * says so from now on (`markUnsavedRefused`), so the next load puts the edit on top whatever the count.
   */
  refused?: (record: { name: string; base: TerminalLayout; revision: number | null; edit: TerminalLayout; set?: LayoutSet }) => void;
  delayMs?: number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

export interface LayoutBase {
  layout: TerminalLayout;
  revision: number | null;
}

export interface RevisionSaver {
  /** An edit: saved after the debounce. */
  queue(layout: TerminalLayout): void;
  /** Save any unsaved edit now; true when a save of what the screen shows left (or is on its way). */
  flush(): boolean;
  /** Whether this screen has an edit the server does not have yet. */
  pending(): boolean;
  /** The layout and revision this screen last read or wrote. */
  base(): LayoutBase | null;
  /** This screen took in the server's layout and has nothing unsaved. */
  synced(layout: TerminalLayout, revision: number | null): void;
  /** A newer layout was read while an edit is unsaved: put the edit on top, show it, save it. */
  rebase(theirs: TerminalLayout, revision: number | null): void;
  /** Another layout is shown: drop the unsaved edit and the base. */
  reset(): void;
  dispose(): void;
}

const same = (a: TerminalLayout, b: TerminalLayout): boolean => JSON.stringify(a) === JSON.stringify(b);

interface Refusal {
  revision: number;
  payload: unknown;
}

function refusal(cause: unknown): Refusal | null {
  if (!(cause instanceof ApiError) || cause.code !== "LAYOUT_REVISION_CHANGED") return null;
  const details = cause.details as { revision?: unknown; layout?: { payload?: unknown } } | undefined;
  return typeof details?.revision === "number" && details.layout ? { revision: details.revision, payload: details.layout.payload } : null;
}

export function createRevisionSaver(options: RevisionSaverOptions): RevisionSaver {
  const delay = options.delayMs ?? 700;
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let handle: unknown = null;
  let base: LayoutBase | null = null;
  let dirty = false;
  /**
   * A save of THIS layout is on its way. ⚠ Per layout, not per saver: `reset` clears it. A save that
   * left before a switch answers into its own epoch only; while it counted here, the next layout's
   * `synced` was dropped as "a save is on its way", that save's answer returned on the epoch check,
   * and the next layout had no base: its next save went out uncompared over another screen's pane.
   */
  let inflight = false;
  let again = false;
  let disposed = false;
  let tries = 0;
  /** A save failed or was refused `LAYOUT_SAVE_TRIES` times: wait for the next edit or read, do not try on a timer. */
  let stalled = false;
  /** Bumped by `reset`: a save that left before a switch does not show its answer on the next layout. */
  let epoch = 0;
  /** The layout of the save on its way (`flush` tells whether that is what the screen shows). */
  let lastSent: TerminalLayout | null = null;

  const stopTimer = (): void => {
    if (handle !== null) cancel(handle);
    handle = null;
  };

  const write = (): void => {
    handle = null;
    if (disposed || !dirty) return;
    if (inflight) {
      again = true;
      return;
    }
    if (!base) {
      // ⚠ Never uncompared: without the revision this screen read, the save would be stored over
      // whatever another screen saved. The read answers with a revision (`rebase`), then this saves.
      options.reread?.();
      return;
    }
    const layout = options.current();
    if (base && same(layout, base.layout)) {
      dirty = false;
      return;
    }
    const name = options.name();
    const sentOn = base;
    const sentEpoch = epoch;
    const set = options.layoutSet?.();
    const named = set ? { set } : {};
    inflight = true;
    lastSent = layout;
    // No fourth argument on a server, which names no set.
    void (set ? options.save(name, layout, sentOn.revision, set) : options.save(name, layout, sentOn.revision)).then(
      (stored) => {
        options.onSaved?.(name);
        if (sentEpoch !== epoch) return;
        tries = 0;
        base = { layout, revision: typeof stored?.revision === "number" ? stored.revision : null };
        // Changed while the save was on its way: that change is the next save.
        if (options.current() !== layout) dirty = true;
        else dirty = false;
      },
      (cause: unknown) => {
        const refused = refusal(cause);
        // The screen moved to another layout, or left the dashboard (`dispose`), before the answer.
        const away = sentEpoch !== epoch || disposed;
        if (cause instanceof ApiError && cause.code === "LAYOUT_SET_CHANGED") {
          // Made on the other set of layouts: never put on top, never kept. `onSaved` forgets what was kept.
          options.onSaved?.(name);
          if (away) return;
          dirty = false;
          again = false;
          stalled = true;
          base = null;
          options.setChanged?.();
          return;
        }
        if (!refused) {
          // Gone from the server (deleted on another screen): nothing to keep it for.
          const gone = cause instanceof ApiError && cause.code === "LAYOUT_NOT_FOUND";
          if (away && !gone) options.keep?.({ name, base: sentOn.layout, revision: sentOn.revision, edit: layout, sent: true, ...named });
          stalled = true;
          if (!away) options.onError?.(cause);
          return;
        }
        const theirs = options.remote(refused.payload);
        if (away) {
          // The screen moved to another layout or left the dashboard meanwhile: put the edit on top once, without showing it,
          // and keep it for that layout's next load when that is refused or fails too.
          const merged = rebaseLayout(sentOn.layout, layout, theirs);
          // Kept as refused before the retry leaves: refused is known now, and a page closed before
          // the retry's answer still has the edit on its next load. A retry that lands forgets it.
          options.keep?.({ name, base: theirs, revision: refused.revision, edit: merged, sent: false, refused: true, ...named });
          void (set ? options.save(name, merged, refused.revision, set) : options.save(name, merged, refused.revision)).then(
            () => options.onSaved?.(name),
            () => undefined,
          );
          return;
        }
        tries += 1;
        const merged = rebaseLayout(sentOn.layout, options.current(), theirs);
        options.refused?.({ name, base: theirs, revision: refused.revision, edit: merged, ...named });
        base = { layout: theirs, revision: refused.revision };
        options.show(merged);
        dirty = true;
        if (tries < LAYOUT_SAVE_TRIES) again = true;
        else stalled = true;
      },
    ).finally(() => {
      if (sentEpoch !== epoch || disposed) return;
      inflight = false;
      const next = again;
      again = false;
      if (next && dirty) write();
      else if (dirty && !stalled && handle === null) handle = schedule(write, delay);
      else if (next) options.reread?.();
    });
  };

  return {
    queue(layout: TerminalLayout): void {
      if (disposed) return;
      void layout;
      dirty = true;
      stalled = false;
      stopTimer();
      handle = schedule(write, delay);
    },
    flush(): boolean {
      stopTimer();
      stalled = false;
      write();
      return inflight && lastSent === options.current();
    },
    pending(): boolean {
      return dirty || inflight;
    },
    base(): LayoutBase | null {
      return base;
    },
    synced(layout: TerminalLayout, revision: number | null): void {
      if (inflight) {
        again = true;
        return;
      }
      base = { layout, revision };
    },
    rebase(theirs: TerminalLayout, revision: number | null): void {
      if (inflight) {
        // The save on its way is refused or stored; either way its answer decides, then this layout is read again.
        again = true;
        return;
      }
      // No base (nothing read since a switch): this screen's edit cannot be told from the server's
      // layout, so the server's arrangement is taken whole and only this screen's view state stays.
      options.show(rebaseLayout(base?.layout ?? options.current(), options.current(), theirs));
      base = { layout: theirs, revision };
      dirty = true;
      tries = 0;
      stalled = false;
      stopTimer();
      write();
    },
    reset(): void {
      stopTimer();
      epoch += 1;
      base = null;
      dirty = false;
      inflight = false;
      lastSent = null;
      again = false;
      tries = 0;
      stalled = false;
    },
    dispose(): void {
      stopTimer();
      disposed = true;
    },
  };
}
