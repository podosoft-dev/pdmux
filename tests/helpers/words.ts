import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// The words on the screen, read from the app's own message catalogs and locale
// list, so that a spec holds for any site language and for edited translations.
const I18N = join(__dirname, "../../apps/web/src/lib/i18n");

export type Messages = { [key: string]: string | Messages };

interface LocaleDefinition {
  code: string;
  name: string;
  enabled: boolean;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** The languages the app offers. */
export const LOCALES = readdirSync(join(I18N, "locales"))
  .filter((file) => file.endsWith(".json"))
  .map((file) => readJson(join(I18N, "locales", file)) as LocaleDefinition)
  .filter((definition) => definition.enabled);

function merge(target: Messages, source: Messages): Messages {
  const result: Messages = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const previous = result[key];
    result[key] = typeof previous === "object" && typeof value === "object" ? merge(previous, value) : value;
  }
  return result;
}

/** The messages that `chain` gives, later languages over earlier ones (loadMessages in messages.ts). */
export function messages(chain: readonly string[]): Messages {
  const modules = readdirSync(join(I18N, "catalogs")).sort((left, right) =>
    Number(left === "app") - Number(right === "app") || left.localeCompare(right));
  let found: Messages = {};
  for (const code of chain) {
    for (const module of modules) {
      const file = join(I18N, "catalogs", module, `${code}.json`);
      if (existsSync(file)) found = merge(found, readJson(file) as Messages);
    }
  }
  return found;
}

/** Matches the whole message `key`, such as `theme.toggle`, in every language of the app. */
export function inEveryLanguage(key: string): RegExp {
  const texts = new Set(LOCALES.map(({ code }) => {
    let found: string | Messages | undefined = messages(["en", code]);
    for (const part of key.split(".")) found = typeof found === "object" ? found[part] : undefined;
    if (typeof found !== "string") throw new Error(`The catalogs have no message ${key}`);
    return found.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }));
  return new RegExp(`^\\s*(?:${[...texts].join("|")})\\s*$`);
}
