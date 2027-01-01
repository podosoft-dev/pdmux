import { rebaseLayout, type TerminalLayout } from "@pdmux/core";
import { canonical, mapHostIds } from "@pdmux/desktop-protocol";
import { layoutHostIds } from "./workspaces";

type Value = Record<string, unknown>;

/** One layout as the last sync left it (`base`), here (`mine`) and on the server (`theirs`), all in `commonForm`. */
export interface LayoutSides {
  /** Undefined: the two sides never held it both. */
  base: Value | undefined;
  mine: Value | null;
  theirs: Value | null;
  /** The server knows that it was deleted; otherwise it only does not know the layout. */
  deleted: boolean;
}

/** `wait`: the server does not know a layout it once held. It stays here and is not sent. */
export type LayoutDecision = { take: "same" | "mine" | "theirs" | "wait" } | { take: "merged"; value: Value };

const same = (a: Value | null, b: Value | null): boolean => canonical(a) === canonical(b);
const payloadOf = (value: Value): Value => (value.payload && typeof value.payload === "object" ? value.payload as Value : {});
const revisionOf = (payload: Value): number => (typeof payload.revision === "number" && Number.isFinite(payload.revision) ? payload.revision : 0);
export function hasPanes(value: Value): boolean {
  const { slots } = payloadOf(value);
  return Array.isArray(slots) && slots.some(Boolean);
}

/**
 * Which side of a layout a sync keeps.
 *
 * ⚠ WHAT BOTH SIDES LAST HELD DECIDES, NEVER WHICH STAMP IS LATER: the stamps come from two clocks, and a server
 * a little ahead of the desktop dropped every edit it had not seen yet. An edit wins over a deletion, both ways.
 */
export function decideLayout({ base, mine, theirs, deleted }: LayoutSides): LayoutDecision {
  if (same(mine, theirs)) return { take: "same" };
  if (!base) {
    if (!theirs) return { take: "mine" };
    if (!mine || !hasPanes(mine)) return { take: "theirs" };
    // Nothing both sides held: every pane was added, and the account's layout keeps its own shape and name.
    return merged({ ...mine, payload: { ...payloadOf(mine), slots: [], cards: {} } }, mine, theirs);
  }
  if (same(mine, base)) return { take: theirs || deleted ? "theirs" : "wait" };
  if (!theirs || same(theirs, base)) return { take: "mine" };
  return mine ? merged(base, mine, theirs) : { take: "theirs" };
}

/** Ours where we changed it, theirs otherwise. */
function pick(base: unknown, mine: unknown, theirs: unknown): unknown {
  return canonical(mine) === canonical(base) ? theirs : mine;
}

/** Both edits in one layout, as a web screen puts its edit on top of a newer one (`rebaseLayout`). */
function merged(base: Value, mine: Value, theirs: Value): LayoutDecision {
  const [was, ours, other] = [payloadOf(base), payloadOf(mine), payloadOf(theirs)];
  const grid = rebaseLayout(was as unknown as TerminalLayout, ours as unknown as TerminalLayout, other as unknown as TerminalLayout);
  const payload: Value = { ...other, ...grid, label: pick(was.label, ours.label, other.label), revision: Math.max(revisionOf(ours), revisionOf(other)) };
  const value = JSON.parse(JSON.stringify({ ...theirs, isDefault: pick(base.isDefault, mine.isDefault, theirs.isDefault), payload })) as Value;
  return same(value, theirs) ? { take: "theirs" } : { take: "merged", value };
}

/**
 * A value in `commonForm` with each host named as `sources` name it: one of this workspace by its sync key, one of
 * another workspace by the server's own id of it.
 */
export function namedAs(value: Value, sources: ReadonlyArray<Value | null | undefined>, keys: ReadonlyMap<string, string>): Value {
  const names = new Map<string, string>();
  for (const source of sources) {
    for (const id of source ? layoutHostIds(source.payload) : []) {
      const key = keys.get(id) ?? id;
      if (!names.has(key)) names.set(key, id);
    }
  }
  return { ...value, payload: mapHostIds(value.payload, names) };
}
