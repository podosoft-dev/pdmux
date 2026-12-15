/**
 * What a person's input into a session was, in a sentence: the run's step that took a wait's
 * `intervened` branch, and a pane whose lease a person stopped. One function, so the two say
 * the same thing.
 *
 * The agent reports it beside the time (`humanInputBy`): `keys` typed through a pdmux
 * terminal, or a `prompt` submitted in the CLI, with the tag a prompt began with and the CLI's
 * own word for how it came in (`origin`). An agent too old to say gives nothing, and the
 * sentence says the source is unknown. Never any of the prompt's text: there is none to show.
 */

export interface HumanInputWords {
  keys: string;
  prompt: string;
  /** `{tag}`: the tag the prompt began with. */
  promptTag: string;
  /** `{origin}`: the CLI's word, or its translation from `origins`. */
  origin: string;
  origins: Record<string, string>;
  /** `{source}`: a source this dashboard has no words for. */
  other: string;
  unknown: string;
}

const WORD = /^[a-z][a-z0-9_-]{0,39}$/;

/** The basis as it arrived, or null when it is absent or not the shape the agent sends. */
export function humanInputOf(value: unknown): { source: string; tag?: string; origin?: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const { source, tag, origin } = value as Record<string, unknown>;
  if (typeof source !== "string" || !WORD.test(source)) return null;
  return {
    source,
    ...(typeof tag === "string" && WORD.test(tag) ? { tag } : {}),
    ...(typeof origin === "string" && WORD.test(origin) ? { origin } : {}),
  };
}

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
}

export function humanInputSentence(value: unknown, words: HumanInputWords): string {
  const by = humanInputOf(value);
  if (!by) return words.unknown;
  if (by.source === "keys") return words.keys;
  if (by.source !== "prompt") return fill(words.other, { source: by.source });
  const said = by.tag ? fill(words.promptTag, { tag: by.tag }) : words.prompt;
  if (!by.origin) return said;
  return `${said} ${fill(words.origin, { origin: words.origins[by.origin] ?? by.origin })}`;
}

/**
 * The sentence for a run's step that took a wait's `intervened` branch; null for any other
 * step, which says nothing about a person.
 */
export function stepIntervention(step: { nodeType: string; branch: string | null; output: Record<string, unknown> | null } | null, words: HumanInputWords): string | null {
  if (!step || step.nodeType !== "agent.wait" || step.branch !== "intervened") return null;
  return humanInputSentence(step.output?.humanInputBy, words);
}

/**
 * The quiet line for a step during which a person answered the CLI's own question through a
 * pdmux terminal (`humanAnswerAt`): the run went on. Null when no answer came.
 */
export function stepAnswer(step: { output: Record<string, unknown> | null } | null, sentence: string, format: (at: string) => string): string | null {
  const at = step?.output?.humanAnswerAt;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
  return fill(sentence, { time: format(at) });
}
