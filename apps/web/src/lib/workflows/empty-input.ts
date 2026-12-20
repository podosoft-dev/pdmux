/**
 * An input left empty, as the editor, the run dialog and the run page treat it.
 *
 * What an empty input means is `resolveInputs` in `@pdmux/core`: an optional text whose default is
 * `""` reads as empty text, and one with no default has no value at all. Here is only what the
 * forms do so that a person can say which of the two they want.
 */
import { mayBeEmpty, type WorkflowInput } from "@pdmux/core";

/** The run page's line shows this many inputs, then how many more there are. */
export const SHOWN_INPUTS = 6;
/** And this much of one value: the line says what a run was started with, not a whole pasted issue. */
const SHOWN_VALUE = 60;

/** Whether the editor offers "read as empty text" for an input: an optional text with no text in its default. */
export function offersEmptyDefault(input: WorkflowInput): boolean {
  return (input.type === "string" || input.type === "text") && input.required !== true && (input.default === undefined || input.default === "");
}

/** The input with "read as empty text" turned on or off: an empty default, or none. */
export function withEmptyDefault(input: WorkflowInput, on: boolean): WorkflowInput {
  const { default: _default, ...rest } = input;
  return on ? { ...rest, default: "" } : rest;
}

/** The input after its default was cleared: none, or empty text again when that is what it was before something was typed. */
export function clearedDefault(input: WorkflowInput, wasEmptyText: boolean): WorkflowInput {
  const none = withEmptyDefault(input, false);
  return wasEmptyText && offersEmptyDefault(none) ? withEmptyDefault(none, true) : none;
}

/**
 * The input made required or optional. A required one has to be filled in, so an empty default says nothing there and goes.
 * ⚠ SWITCHED OFF IS WRITTEN DOWN, `required: false`: without the key the file would no longer say what its author chose,
 * and a file that had the key would lose it. An input nobody switches keeps what it has, the key or none.
 */
export function withRequired(input: WorkflowInput, required: boolean): WorkflowInput {
  if (!required) return { ...input, required: false };
  return { ...(input.default === "" ? withEmptyDefault(input, false) : input), required: true };
}

/**
 * What the run dialog sends. A field left empty is left out, and so takes its default, except where
 * empty text is a value of its own: somebody who cleared a default there means the empty text.
 */
export function givenInputs(inputs: readonly WorkflowInput[], values: Readonly<Record<string, string | boolean>>): Record<string, unknown> {
  const given: Record<string, unknown> = {};
  for (const input of inputs) {
    const value = values[input.key];
    if (value === undefined || (value === "" && !mayBeEmpty(input))) continue;
    given[input.key] = value;
  }
  return given;
}

export interface ShownInput {
  key: string;
  /** Null for empty text: the page says so in words, because a blank looks like something missing. */
  value: string | null;
  /** True for an input of the workflow the run got no value for, not even empty text: a step that reads it fails. */
  missing?: true;
}

/**
 * The inputs a run was started with, in the order it holds them, then those of `declared` it has no value for, cut to
 * what one line can carry.
 */
export function shownInputs(inputs: Readonly<Record<string, string | number | boolean>>, declared: ReadonlyArray<Pick<WorkflowInput, "key">> = []): { shown: ShownInput[]; more: number } {
  const given = Object.entries(inputs).map(([key, value]): ShownInput => ({ key, value: value === "" ? null : shortValue(String(value)) }));
  const all = [...given, ...declared.filter(({ key }) => !Object.hasOwn(inputs, key)).map(({ key }): ShownInput => ({ key, value: null, missing: true }))];
  return { shown: all.slice(0, SHOWN_INPUTS), more: Math.max(0, all.length - SHOWN_INPUTS) };
}

/** One line of a value, cut between characters and never inside one. */
function shortValue(value: string): string {
  const points = Array.from(value.replace(/\s+/gu, " "));
  return points.length > SHOWN_VALUE ? `${points.slice(0, SHOWN_VALUE).join("")}…` : points.join("");
}
