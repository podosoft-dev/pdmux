/** Host names drawn before "Show all". */
export const NAMES_SHOWN = 5;

/** The names in one line; more than a few are counted. `more`: a text with `{hosts}` and `{count}`. */
export function namesLine(all: readonly string[], every: boolean, more: (hosts: string, count: number) => string): string {
  if (every || all.length <= NAMES_SHOWN) return all.join(", ");
  return more(all.slice(0, NAMES_SHOWN).join(", "), all.length - NAMES_SHOWN);
}
