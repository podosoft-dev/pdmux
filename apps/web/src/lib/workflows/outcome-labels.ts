/**
 * An outcome's names in other languages, as the panel edits them (`labels` on a command's or a task's outcome). It is
 * the approval options' `labels` again: a box per language, empty meaning "show the name". The name stays the identifier;
 * what a reader sees is `outcomeLabel` in `@pdmux/core`.
 */
import { workflowLanguage } from "@pdmux/core";

/** An outcome's name in the language a workflow is made in: its `labels`, left out for English, where the name already reads as itself. */
export function labelsIn(locale: string, word: string): { labels?: Record<string, string> } {
  const language = workflowLanguage(locale);
  return language === "" || language === "en" ? {} : { labels: { [language]: word } };
}

type Row = Record<string, unknown>;

function record(value: unknown): Row {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

/** The languages a row's boxes are shown for: the app's own, then any other the rows were already written in, so nothing written is hidden. */
export function outcomeLanguages(rows: readonly Row[], appLocales: readonly string[]): string[] {
  const languages = new Set(appLocales.map((locale) => workflowLanguage(locale)).filter(Boolean));
  for (const row of rows) for (const language of Object.keys(record(row.labels))) languages.add(language);
  return [...languages];
}

/** What a language's box shows: empty when the author wrote nothing for it. */
export function outcomeLabelIn(row: Row, language: string): string {
  const label = record(row.labels)[language];
  return typeof label === "string" ? label : "";
}

/** A row with one label set. An empty box removes the label, and with the last one the `labels` entry, so a cleared box falls back to the name. */
export function withOutcomeLabel(row: Row, language: string, value: string): Row {
  const labels = { ...record(row.labels), [language]: value };
  if (value.length === 0) delete labels[language];
  const rest = { ...row };
  delete rest.labels;
  return Object.keys(labels).length > 0 ? { ...rest, labels } : rest;
}
