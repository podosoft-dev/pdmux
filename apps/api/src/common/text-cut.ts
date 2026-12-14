/**
 * Cutting and cleaning text that comes from somewhere else.
 *
 * ⚠ A CUT MADE BY UTF-16 UNIT CAN END INSIDE A SURROGATE PAIR, and a lone surrogate is not text: PostgreSQL's
 * `jsonb` refuses it ("Unicode low surrogate must follow a high surrogate"). Every cut of foreign text goes
 * through `cutText`, and what is stored passes `wellFormed`.
 */

/** A code point that continues the one before it: a combining mark, a joiner, a variation selector. */
const CONTINUES = /^[\p{M}‍︀-️]/u;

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
  // A mark that follows the cut belongs to the character before it: leave that character out too.
  while (end > 0 && CONTINUES.test(text.slice(end))) {
    const last = [...text.slice(0, end)].pop() ?? "";
    end -= last.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `text` with every lone surrogate replaced by U+FFFD. */
export function wellFormed(text: string): string {
  return LONE_SURROGATE.test(text) ? text.replace(LONE_SURROGATE, "�") : text;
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
