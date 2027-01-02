import { CARD_WIDGETS, cardPrefs, type CardRecord, type CardWidget } from "@pdmux/core";
import type { SyncConflict } from "@pdmux/desktop-protocol";

export interface ConflictWords {
  name: string; address: string; description: string; tags: string; services: string; repositories: string; order: string; state: string;
  theme: string; themes: Record<string, string>; language: string; languages: Record<string, string>;
  widgets: Record<CardWidget, string>; card: string; expanded: string; collapsed: string;
  on: string; off: string; none: string; deleted: string;
}
/** One thing that differs, in words. */
export interface ConflictField { name: string; local: string; server: string }

type Value = Record<string, unknown>;
const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
/** In the order the person gave them: the order itself is part of what a conflict can be about. */
const rows = (value: unknown): Value[] =>
  Array.isArray(value) ? (value as Value[]).toSorted((a, b) => Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0)) : [];
const line = (parts: string[], row: Value, words: ConflictWords): string => [...parts, ...(row.enabled === false ? [words.off] : [])].filter(Boolean).join(" · ");

function hostFields(value: Value, words: ConflictWords): Array<[string, string]> {
  return [
    [words.name, text(value.label)], [words.address, text(value.address)], [words.description, text(value.description)],
    [words.tags, Array.isArray(value.tags) ? value.tags.map(text).join(", ") : ""],
    [words.services, rows(value.services).map((row) => line([text(row.label), text(row.port), row.probe === "none" ? "" : text(row.probe), text(row.path), text(row.urlTemplate)], row, words)).join("\n")],
    [words.repositories, rows(value.roots).map((row) => line([text(row.path)], row, words)).join("\n")],
    [words.order, text(value.sortOrder)], [words.state, value.enabled === false ? words.off : words.on],
  ];
}

/** A card nobody set shows its defaults, so a side without settings is read the same way. */
function cardFields(value: Value | null, words: ConflictWords): Array<[string, string]> {
  const card = (value?.widgets ?? {}) as CardRecord;
  const shown = cardPrefs({ card }, "card");
  return [
    ...CARD_WIDGETS.map((widget): [string, string] => [words.widgets[widget], shown[widget] ? words.on : words.off]),
    [words.card, card.open === true ? words.expanded : words.collapsed], [words.order, typeof card.order === "number" ? String(card.order + 1) : ""],
  ];
}

function appearanceFields(value: Value | null, words: ConflictWords): Array<[string, string]> {
  return [[words.theme, words.themes[text(value?.theme)] ?? ""], [words.language, words.languages[text(value?.locale)] ?? ""]];
}

/**
 * What a synchronization conflict is about, for the person who chooses: only what differs, by the names the app uses
 * for it. Empty when the two sides differ in nothing a person sees (the ids of two services, for one).
 */
export function conflictFields({ local, server }: Pick<SyncConflict, "local" | "server">, words: ConflictWords): ConflictField[] {
  const host = local.kind !== "widgets" && local.kind !== "appearance";
  if (host && (!local.value || !server.value)) {
    const side = (value: Value | null): string => (value ? text(value.label) || words.none : words.deleted);
    return local.value || server.value ? [{ name: words.name, local: side(local.value), server: side(server.value) }] : [];
  }
  const fields = (value: Value | null): Array<[string, string]> =>
    local.kind === "widgets" ? cardFields(value, words) : local.kind === "appearance" ? appearanceFields(value, words) : hostFields(value ?? {}, words);
  const there = fields(server.value);
  return fields(local.value).flatMap(([name, mine], at) => {
    const theirs = there[at]![1];
    return mine === theirs ? [] : [{ name, local: mine || words.none, server: theirs || words.none }];
  });
}
