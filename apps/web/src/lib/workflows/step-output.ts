/** What a step's output shows in the run view, one row per key. */
import { cutText, textLength } from "@pdmux/core";
import type { Messages } from "#lib/i18n/messages.js";
import { WHOLE_OUTPUT_KEYS, shownWhole } from "./run-model";

/** Text longer than this is cut in the panel; the API's own bounds still apply. */
export const OUTPUT_TEXT_LIMIT = 4_000;

export type OutputRow = { key: string; text: string; block: boolean; whole: boolean };

/**
 * The rows of an output. A key with nothing to show is left out: a row with only its name (an empty list of skipped files)
 * reads as a value that failed to load. `omit` leaves out the keys the view says another way (a sentence above, its own rows).
 */
export function outputRows(output: Record<string, unknown> | null, omit: (key: string) => boolean = () => false): OutputRow[] {
  if (!output) return [];
  return Object.entries(output).flatMap(([key, value]): OutputRow[] => {
    if (omit(key)) return [];
    if (value === null || value === undefined || value === "") return [];
    if (Array.isArray(value) && value.length === 0) return [];
    let text: string;
    if (typeof value === "string") text = value;
    else if (typeof value === "number" || typeof value === "boolean") text = String(value);
    else if (Array.isArray(value) && value.every((item) => typeof item === "string")) text = value.join("\n");
    else text = JSON.stringify(value);
    // A whole key is bounded by the contract (a path of at most 1024 bytes) and never cut.
    if (WHOLE_OUTPUT_KEYS.includes(key)) return [{ key, text: shownWhole(text), block: false, whole: true }];
    // Cut on whole characters: a cut inside an emoji draws half of it as a replacement mark.
    const cut = textLength(text) > OUTPUT_TEXT_LIMIT ? `${cutText(text, OUTPUT_TEXT_LIMIT)}…` : text;
    return [{ key, text: cut, block: cut.includes("\n") || cut.length > 80, whole: false }];
  });
}

/** How much of a sent notification's body the engine keeps (`notify-body.ts` in the API); the run view says so when it is cut. */
export const NOTIFY_BODY_KEPT = 16_384;

/** Only the engine's own field names have labels. A custom key is shown as written. */
export function outputName(key: string, copy: Messages["workflows"]): string {
  const names: Readonly<Record<string, string>> = copy.runView.outputNames;
  return Object.hasOwn(names, key) ? names[key] ?? key : key;
}
