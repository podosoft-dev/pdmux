import type adminEnglish from "./catalogs/admin-dashboard/en.json";
import type appEnglish from "./catalogs/app/en.json";

export interface LocaleDefinition {
  code: string;
  name: string;
  direction: "ltr" | "rtl";
  enabled: boolean;
}

type JsonObject = Record<string, unknown>;

export type ModuleMessages = {
  // Modules add their typed message namespaces here.
  // podokit:begin:message-types
  // podokit:end:message-types
};

export type Messages = typeof adminEnglish & typeof appEnglish & ModuleMessages;
export type Locale = string;

const definitionFiles = import.meta.glob<{ default: LocaleDefinition }>("./locales/*.json", {
  eager: true,
});
const catalogFiles = import.meta.glob<{ default: JsonObject }>("./catalogs/*/*.json");

function definitions(): LocaleDefinition[] {
  return Object.values(definitionFiles)
    .map((module) => module.default)
    .filter((definition) => definition.enabled)
    .sort((left, right) => left.code.localeCompare(right.code));
}

export const localeDefinitions = definitions();
export const LOCALES = localeDefinitions.map((definition) => definition.code);
export const defaultLocale: Locale = "en";
export const localeNames: Record<string, string> = Object.fromEntries(
  localeDefinitions.map((definition) => [definition.code, definition.name]),
);

/** The enabled locale `value` names (case-insensitively), or null. */
export function matchLocale(value: string | undefined | null): Locale | null {
  if (!value) return null;
  const exact = localeDefinitions.find((definition) => definition.code === value);
  if (exact) return exact.code;
  const insensitive = localeDefinitions.find(
    (definition) => definition.code.toLowerCase() === value.toLowerCase(),
  );
  return insensitive?.code ?? null;
}

export function resolveLocale(value: string | undefined | null): Locale {
  return matchLocale(value) ?? defaultLocale;
}

/**
 * The language a page renders in: a signed-in person's preference (the account's
 * `locale`), then the `locale` cookie the language switch writes, then the site
 * default, then the app default. A preference this app has no catalog for is skipped.
 */
export function resolvePageLocale(input: {
  preference?: string | null;
  cookie?: string | null;
  site?: string | null;
}): Locale {
  return matchLocale(input.preference) ?? resolveLocale(input.cookie || input.site || undefined);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Merge `source` over `target`, object by object: a later catalogue adds keys to a namespace or replaces them. */
export function mergeCatalog(target: JsonObject, source: JsonObject): JsonObject {
  const result: JsonObject = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const previous = result[key];
    result[key] = isObject(previous) && isObject(value) ? mergeCatalog(previous, value) : value;
  }
  return result;
}

function catalogCode(path: string): string | null {
  const match = path.match(/\/([^/]+)\.json$/);
  return match?.[1] ?? null;
}

/**
 * The order one locale's catalogues merge in: the modules' first, the app-owned
 * `catalogs/app/<code>.json` last, so the app's words win (its names for its own audit
 * actions under `auditActions`, or a replacement for a module's word).
 */
export function catalogOrder(paths: string[]): string[] {
  return [...paths].sort((left, right) => {
    const leftApp = left.includes("/app/") ? 1 : 0;
    const rightApp = right.includes("/app/") ? 1 : 0;
    return leftApp - rightApp || left.localeCompare(right);
  });
}

async function loadCatalog(code: string): Promise<JsonObject> {
  const paths = catalogOrder(Object.keys(catalogFiles).filter((path) => catalogCode(path) === code));
  let catalog: JsonObject = {};
  for (const path of paths) {
    const loader = catalogFiles[path];
    if (!loader) continue;
    catalog = mergeCatalog(catalog, (await loader()).default);
  }
  return catalog;
}

async function mergeMessages(selected: Locale, fallback: Locale): Promise<Messages> {
  const candidates = [defaultLocale, fallback, selected];
  // A later catalog has higher priority. Keep the last occurrence so selecting
  // the built-in English fallback still overrides a non-English site default.
  const chain = candidates.filter((code, index) => candidates.lastIndexOf(code) === index);
  let catalog: JsonObject = {};
  for (const code of chain) catalog = mergeCatalog(catalog, await loadCatalog(code));
  return catalog as Messages;
}

// Catalogs are static in a build, so each locale pair is merged once and every
// caller shares the same object. Treat it as read-only.
const merged = new Map<string, Promise<Messages>>();

export function loadMessages(
  locale: string,
  configuredFallback?: string | null,
): Promise<Messages> {
  const selected = resolveLocale(locale);
  const fallback = resolveLocale(configuredFallback);
  // Development re-merges so an edited catalog shows up on the next load.
  if (import.meta.env.DEV) return mergeMessages(selected, fallback);
  const key = `${selected}\u0000${fallback}`;
  let messages = merged.get(key);
  if (!messages) {
    messages = mergeMessages(selected, fallback);
    messages.catch(() => merged.delete(key));
    merged.set(key, messages);
  }
  return messages;
}
