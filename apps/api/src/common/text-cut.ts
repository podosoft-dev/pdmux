/**
 * Cutting and cleaning text that comes from somewhere else.
 *
 * ⚠ A CUT MADE BY UTF-16 UNIT CAN END INSIDE A SURROGATE PAIR, and a lone surrogate is not text: PostgreSQL's
 * `jsonb` refuses it ("Unicode low surrogate must follow a high surrogate"). Every cut of foreign text goes
 * through `cutText`, and what is stored passes `wellFormed`.
 */

/** A code point that continues the one before it: a combining mark, a joiner, a variation selector. */
const CONTINUES = /^[\p{M}‍︀-️]/u;

/** How many code points a cut backs off over to keep a character with its marks. */
const MAX_BACKOFF = 8;

const isHigh = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * `text` cut to at most `max` UTF-16 units without splitting a character: never inside a surrogate pair,
 * and never between a character and the combining mark, joiner or variation selector that follows it.
 * `truncated` says whether anything was cut.
 */
export function cutText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  let end = 0;
  for (const char of text) {
    if (end + char.length > max) break;
    end += char.length;
  }
  // A mark that follows the cut belongs to the character before it: leave that character out too. This works on
  // code units and looks at two units at a time, so the cost does not grow with the text. It backs off over at most
  // `MAX_BACKOFF` code points: a base character followed by thousands of marks is not a character anyone reads, and
  // giving up its whole run would return nothing, so past that the cut stays at the limit.
  let back = end;
  let steps = 0;
  while (back > 0 && steps < MAX_BACKOFF && CONTINUES.test(text.slice(back, back + 2))) {
    const pair = back >= 2 && isLow(text.charCodeAt(back - 1)) && isHigh(text.charCodeAt(back - 2));
    back -= pair ? 2 : 1;
    steps += 1;
  }
  if (!CONTINUES.test(text.slice(back, back + 2))) end = back;
  return { text: text.slice(0, end), truncated: true };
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
