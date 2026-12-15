import { cutText as cutCodePoints } from "@pdmux/core";
import type { ValueTransformer } from "typeorm";
import { AppException } from "./app-exception";

/**
 * Cutting and cleaning text that comes from somewhere else.
 *
 * ⚠ A CUT MADE BY UTF-16 UNIT CAN END INSIDE A SURROGATE PAIR, and a lone surrogate is not text: PostgreSQL's
 * `jsonb` refuses it ("Unicode low surrogate must follow a high surrogate"), as it refuses a NUL. Every cut of
 * foreign text goes through `cutText`, which counts code points, and what is stored passes `wellFormed`.
 */

/** A code point that continues the one before it: a combining mark, a joiner, a variation selector. */
const CONTINUES = /^[\p{M}‍︀-️]/u;

/** How many code points a cut backs off over to keep a character with its marks. */
const MAX_BACKOFF = 8;

const isHigh = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * `text` cut to at most `max` characters without splitting one, and `truncated` when a character was cut off.
 *
 * ⚠ ONE CUT FOR THE PRODUCT. The counting and the cleaning are `@pdmux/core`'s `cutText`: characters are code points,
 * as PostgreSQL's varchar and zod count them, a NUL is dropped and a lone surrogate becomes U+FFFD. This adds what a
 * reader sees: a cut never falls between a character and the combining mark, joiner or variation selector after it.
 * A budget that is not in characters stays the caller's (`issue-save.ts` fits a file to a size in bytes).
 */
export function cutText(text: string, max: number): { text: string; truncated: boolean } {
  // One character past the limit says whether anything is cut and which character follows the cut, and the cost
  // stays with `max`, not the text: `issue-save.ts` calls this a few dozen times on a whole file.
  const clean = cutCodePoints(text, max + 1);
  let end = cutCodePoints(clean, max).length;
  if (end === clean.length) return { text: clean, truncated: false };
  // A mark that follows the cut belongs to the character before it: leave that character out too. This works on
  // code units and looks at two units at a time, so the cost does not grow with the text. It backs off over at most
  // `MAX_BACKOFF` code points: a base character followed by thousands of marks is not a character anyone reads, and
  // giving up its whole run would return nothing, so past that the cut stays at the limit.
  let back = end;
  let steps = 0;
  while (back > 0 && steps < MAX_BACKOFF && CONTINUES.test(clean.slice(back, back + 2))) {
    const pair = back >= 2 && isLow(clean.charCodeAt(back - 1)) && isHigh(clean.charCodeAt(back - 2));
    back -= pair ? 2 : 1;
    steps += 1;
  }
  if (!CONTINUES.test(clean.slice(back, back + 2))) end = back;
  return { text: clean.slice(0, end), truncated: true };
}

/**
 * What would make a path read as something else on a screen or in a record: control characters, the line and
 * paragraph separators, and every format character: the marks and overrides that reorder text (U+061C, U+200E,
 * U+202A to U+202E, U+2066 to U+2069) and the ones that draw nothing (U+200B to U+200D, U+2060, U+FEFF), which
 * would make two different folders read the same.
 */
const UNSAFE_IN_PATH = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/**
 * A host path as a record or a page shows it: each character `UNSAFE_IN_PATH` names as U+FFFD, well-formed, and
 * cut with `cutText` to at most `max` UTF-16 units, with `…` after a cut. What it returns is for reading, never a
 * path to use.
 */
export function shownPath(path: string, max: number): string {
  const cut = cutText(wellFormed(path.replace(UNSAFE_IN_PATH, "\ufffd")), max);
  return cut.truncated ? `${cut.text}…` : cut.text;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]|\u0000/g;

/** `text` with every lone surrogate and every NUL (`jsonb` refuses both) replaced by U+FFFD. */
export function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, "\ufffd");
}

/** `value` with every string in it (and every key) made well-formed; other values are returned as they are.
 *
 * ⚠ KNOWN LIMIT: two keys that differ only in a bad character become one key, and the later value wins (`{"a\u0000": 1, "a\ufffd": 2}`
 * stores one key). It is only for machine state a program sent, never for typed text, which `assertStorable` refuses instead.
 */
export function wellFormedDeep<T>(value: T): T {
  if (typeof value === "string") return wellFormed(value) as T;
  if (Array.isArray(value)) return value.map((item) => wellFormedDeep(item)) as T;
  if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [wellFormed(key), wellFormedDeep(item)])) as T;
  }
  return value;
}

/**
 * The transformer of a `jsonb` column that holds text from outside: every write of it (insert, save, update, a query
 * builder's `set`) stores `wellFormedDeep(value)`, so a NUL or a lone surrogate a service, a webhook or a program sent
 * is replaced instead of failing the whole write. On the column, not at each write, so a new writer cannot forget it.
 */
export const WELL_FORMED_JSON: ValueTransformer = {
  to: (value: unknown): unknown => wellFormedDeep(value),
  from: (value: unknown): unknown => value,
};

/**
 * Refuses text a person typed when it holds a character the database cannot keep: a NUL, or a lone surrogate (which the
 * driver would swap for U+FFFD without a word). Text somebody typed is never changed silently, and it never reaches the
 * database to fail there as a 500: it is answered 400 `TEXT_NOT_STORABLE`, naming the fields. One check for every value a
 * person types, called where it enters its service so the HTTP route and the MCP tool, which both call the service, share it.
 * (Text that comes from a program or a host is cleaned instead: `wellFormed`.)
 */
export function assertStorable(fields: Record<string, unknown>, limits: StorableWalk = STORABLE_WALK): void {
  const bad: string[] = [];
  const past: string[] = [];
  for (const [name, value] of Object.entries(fields)) {
    const found = unstorable(name, value, limits);
    if (found === null) continue;
    // A path holds the caller's own keys, so it is cut like any text (a 200,000-character key must not come back whole).
    (found.bound ? past : bad).push(cutText(found.path, PATH_MAX).text);
  }
  // The bound has its own code and sentence: a value that is merely too big to look through holds no bad character.
  if (past.length > 0) {
    throw new AppException("TEXT_TOO_COMPLEX", `The value is nested too deeply or has too many parts to check: ${past.join(", ")}`, 400, { fields: past });
  }
  if (bad.length > 0) {
    throw new AppException("TEXT_NOT_STORABLE", `The text has a character that cannot be stored: ${bad.join(", ")}`, 400, { fields: bad });
  }
}

/** The longest path `assertStorable` answers with, in code points. */
const PATH_MAX = 200;

export interface StorableWalk {
  /** Containers nested deeper than this are not walked (the walk is recursive, so this is what keeps the stack safe). */
  readonly depth: number;
  /** Values (every leaf, strings and numbers alike) and keys counted before the walk gives up. */
  readonly count: number;
}

/** What a value typed into a small form gets: how deep, and how many values and keys, `assertStorable` walks before it gives up. */
export const STORABLE_WALK: StorableWalk = { depth: 12, count: 20_000 };

/**
 * Where in `value` the first string that cannot be stored is, as a path from `name` (`definition.nodes[2].config.label`;
 * a bad key is named by the object that holds it), or where the walk went past its bound. Null when every string and key
 * can be stored. The path is made of the caller's own field names and positions, never of the text.
 */
function unstorable(name: string, value: unknown, limits: StorableWalk): { path: string; bound: boolean } | null {
  let seen = 0;
  const walk = (item: unknown, path: string, depth: number): { path: string; bound: boolean } | null => {
    if (typeof item !== "object" || item === null) {
      seen += 1;
      if (seen > limits.count) return { path, bound: true };
      return typeof item === "string" && wellFormed(item) !== item ? { path, bound: false } : null;
    }
    // A container is a value too: millions of empty ones must stop at the bound like millions of numbers.
    seen += 1;
    if (seen > limits.count) return { path, bound: true };
    if (depth >= limits.depth) return { path, bound: true };
    if (Array.isArray(item)) {
      for (let index = 0; index < item.length; index += 1) {
        const found = walk(item[index], `${path}[${index}]`, depth + 1);
        if (found) return found;
      }
      return null;
    }
    for (const [key, entry] of Object.entries(item)) {
      seen += 1;
      if (seen > limits.count) return { path, bound: true };
      if (wellFormed(key) !== key) return { path, bound: false };
      const found = walk(entry, /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[…]`, depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(value, name, 0);
}

/** The transformer of a text or varchar column that holds text from outside (a provider's answer, a host's stat): see `WELL_FORMED_JSON`. */
export const WELL_FORMED_TEXT: ValueTransformer = {
  to: (value: unknown): unknown => (typeof value === "string" ? wellFormed(value) : Array.isArray(value) ? value.map((item) => (typeof item === "string" ? wellFormed(item) : item)) : value),
  from: (value: unknown): unknown => value,
};

/** SQLSTATE 22021 (a NUL byte in text) and 22P05 (a NUL escape in jsonb): the database refusing a character it cannot keep. */
const UNSTORABLE_TEXT_STATES = new Set(["22021", "22P05"]);

/**
 * Whether an error, or one it wraps, is PostgreSQL refusing a NUL in a value that came with the request (a query filter, a path,
 * a body field no service checked). A net behind `assertStorable`: the caller's text is the mistake, so it is answered 400, not 500.
 * Bun SQL reports the state as `errno`, pg as `code`; TypeORM keeps the driver's error as `driverError`. SQLite never raises it.
 */
export function isUnstorableTextError(error: unknown): boolean {
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length > 0 && seen.size < 16) {
    const current = pending.shift();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    const state = (current as { errno?: unknown; code?: unknown }).errno ?? (current as { code?: unknown }).code;
    if (typeof state === "string" && UNSTORABLE_TEXT_STATES.has(state)) return true;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && UNSTORABLE_TEXT_STATES.has(code)) return true;
    pending.push(current.cause, (current as { driverError?: unknown }).driverError);
  }
  return false;
}
