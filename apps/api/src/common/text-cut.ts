import { cutText as cutCodePoints } from "@pdmux/core";
import type { ValueTransformer } from "typeorm";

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

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]|\u0000/g;

/** `text` with every lone surrogate and every NUL (`jsonb` refuses both) replaced by U+FFFD. */
export function wellFormed(text: string): string {
  return text.replace(LONE_SURROGATE, "\ufffd");
}

/** `value` with every string in it (and every key) made well-formed; other values are returned as they are. */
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
