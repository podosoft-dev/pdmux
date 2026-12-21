const PLURAL = /\{(\w+),\s*plural,((?:\s*(?:=\d+|[a-z]+)\s*\{(?:[^{}]|\{\w+\})*\})+)\s*\}/g;
const PLURAL_TEXT = /(=\d+|[a-z]+)\s*\{((?:[^{}]|\{\w+\})*)\}/g;

/**
 * Replaces each `{count, plural, =1 {# team} other {# teams}}` in `template` with its
 * text for `values.count`. `locale` is read only for a text that names a plural
 * category: `=1` is right in every language, also for English shown in its place.
 */
export function choosePlurals(
  template: string,
  values: Record<string, string | number>,
  locale: () => string,
): string {
  return template.replace(PLURAL, (match, key: string, list: string) => {
    const value = values[key];
    if (value === undefined) return match;
    const texts = new Map([...list.matchAll(PLURAL_TEXT)].map(([, name, text]) => [name, text]));
    const text = texts.get(`=${value}`)
      ?? texts.get(new Intl.PluralRules(locale()).select(Number(value)))
      ?? texts.get("other");
    return text === undefined ? match : text.replaceAll("#", String(value));
  });
}
