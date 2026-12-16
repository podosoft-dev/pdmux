import { isTriggerType, resolveInputs, triggerOf, withInputDefaults, type WorkflowDefinition, type WorkflowIssue } from "@pdmux/core";

type Values = Record<string, unknown>;
type Held = Record<string, string | number | boolean>;

/** The inputs a trace follows, and which of the declared ones it does not know. Every other one that is missing is absent, as in a run. */
export interface TracedInputs {
  inputs: Values;
  notGiven: string[];
  /** Nobody gave any, and nobody would: they are what the workflow's own trigger starts it with. */
  fromTrigger: boolean;
}

/**
 * The inputs of a trace, by the function a run is started with (`resolveInputs`), so a trace and a run of the same inputs go
 * the same way.
 *
 * - What the caller gives is the whole of it, also `{}`: refused for the reasons a start is, and one left out is absent.
 * - A past run's alone are what that run held, with this version's defaults; an input this version no longer has is left out.
 *   A required one the run did not have is not known: a start would have had to give it.
 * - Nothing given: a schedule, a webhook or an event starts the workflow with the defaults and nothing else, so that is what is
 *   followed. A person would fill in a form, so what has no default there is not known.
 * - A past run whose inputs the reader is not given (`pastRun` null, `ofRun` true): the defaults, and the rest is not known.
 */
export function tracedInputs(definition: WorkflowDefinition, given: Values | undefined, pastRun: Values | null, ofRun: boolean): { ok: true; traced: TracedInputs } | { ok: false; issues: WorkflowIssue[] } {
  const held = pastRun === null ? null : stillDeclared(definition, pastRun);
  if (given !== undefined) {
    const resolved = resolveInputs(definition.inputs, { ...held, ...given });
    return resolved.ok ? { ok: true, traced: { inputs: resolved.values, notGiven: [], fromTrigger: false } } : resolved;
  }
  const inputs = withInputDefaults(definition.inputs, held ?? {});
  const type = triggerOf(definition)?.type;
  const fromTrigger = !ofRun && type !== undefined && isTriggerType(type) && type !== "trigger.manual";
  // Known to be absent: an optional one a past run did not have, or that a trigger has no way to give.
  const known = held !== null || fromTrigger;
  const notGiven = definition.inputs.filter((input) => !Object.hasOwn(inputs, input.key) && (input.required === true || !known)).map((input) => input.key);
  return { ok: true, traced: { inputs, notGiven, fromTrigger: fromTrigger && definition.inputs.length > 0 } };
}

/** A past run's inputs this version still declares, and whose value it would still take. */
function stillDeclared(definition: WorkflowDefinition, pastRun: Values): Held {
  const held: Held = {};
  for (const input of definition.inputs) {
    if (!Object.hasOwn(pastRun, input.key)) continue;
    const resolved = resolveInputs([input], { [input.key]: pastRun[input.key] });
    if (resolved.ok) Object.assign(held, resolved.values);
  }
  return held;
}
