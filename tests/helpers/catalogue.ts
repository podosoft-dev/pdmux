import english from "../../apps/web/src/lib/i18n/catalogs/app/en.json";
import korean from "../../apps/web/src/lib/i18n/catalogs/app/ko.json";

/**
 * The app's own words, read from its catalogues: a spec never types a translated string. A spec
 * whose account may be in either language builds its expectation from the same key in each, so a
 * wording change in a catalogue moves the spec with it.
 */
export type Language = "en" | "ko";
export const LANGUAGES: readonly Language[] = ["en", "ko"];
const CATALOGUES: Record<Language, unknown> = { en: english, ko: korean };

/** The string at a dotted key in one language, with `{name}` placeholders filled. */
export function text(language: Language, key: string, values: Record<string, string | number> = {}): string {
  const found = key.split(".").reduce<unknown>((node, part) => (node && typeof node === "object" ? (node as Record<string, unknown>)[part] : undefined), CATALOGUES[language]);
  if (typeof found !== "string") throw new Error(`no ${language} string at ${key}`);
  return found.replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));
}

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A pattern matching what `build` gives in any language; `exact` anchors it to the whole text, spaces aside. */
export function inAnyLanguage(build: (language: Language) => string, options: { exact?: boolean; flags?: string } = {}): RegExp {
  const body = LANGUAGES.map((language) => escape(build(language))).join("|");
  return new RegExp(options.exact ? `^\\s*(?:${body})\\s*$` : `(?:${body})`, options.flags ?? "");
}
