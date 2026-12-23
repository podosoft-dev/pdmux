import type { Messages } from "#lib/i18n/messages.js";

/** Built-in choices have display words. Preserve values supplied by custom programs and future versions. */
export function valueLabel(name: string, value: string, copy: Messages["workflows"]): string {
  const labels = (copy.values as Record<string, Record<string, string> | undefined>)[name];
  return labels && Object.hasOwn(labels, value) ? labels[value] ?? value : value;
}
