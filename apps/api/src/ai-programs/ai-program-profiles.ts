import {
  AI_PROGRAM_IDS,
  BUILTIN_PROGRAM_HINTS,
  hasScreenRules,
  permissionArgsOf,
  PROGRAM_PERMISSION_MODES,
  programCapsOf,
  programCapsOfSpec,
  type AiProgramSpec,
  type ProgramCaps,
} from "@pdmux/core";
import { AI_PROFILES, type AiProfileInput, type AiProfileRule } from "@pdmux/protocol";

/**
 * An organization's program definitions as the agent and the editor see them.
 *
 * Free of TypeORM and HTTP so the mapping — the part that decides what a host will
 * type — is tested on its own.
 */

/** Between pasting a prompt and pressing Enter: what the built-ins that paste use. */
const ENTER_DELAY_MS = 250;

function builtinOf(id: string): AiProfileInput | undefined {
  return AI_PROFILES.find((profile) => profile.id === id);
}

function baseName(command: string): string {
  return command.split("/").filter(Boolean).pop() ?? command;
}

function rulesOf(spec: AiProgramSpec): AiProfileRule[] {
  // First match wins, so a question on screen beats the status line, which beats the prompt.
  const rules: AiProfileRule[] = [];
  if (spec.waitingPattern) rules.push({ state: "waiting", pattern: spec.waitingPattern });
  if (spec.busyPattern) rules.push({ state: "busy", pattern: spec.busyPattern });
  if (spec.readyPattern) rules.push({ state: "idle", pattern: spec.readyPattern });
  return rules;
}

/**
 * The profile the agent receives for a definition.
 *
 * ⚠ THE AGENT REPLACES A BUILT-IN WHOLE (`activity.Merge`), it does not merge fields. So
 * an override that only changes how the CLI starts carries the built-in's screen rules,
 * prompt and model patterns with it; without them the agent would stop recognising a
 * CLI it recognised before the override, and every start would time out.
 */
export function profileOfSpec(spec: AiProgramSpec): AiProfileInput {
  const builtin = builtinOf(spec.id);
  const ownRules = hasScreenRules(spec);
  // The rows that show which mode the CLI is in are drawn by the CLI, like its screen: kept while
  // the built-in's screen rules are, so a start in `auto` can still tell the CLI did not take it
  // (the manual mode's row with its flag, or with arguments for `auto`: what it is read for).
  const shownOf = (mode: string): { shown?: string } => {
    const shown = ownRules ? undefined : builtin?.launch?.permission?.find((entry) => entry.mode === mode)?.shown;
    return shown === undefined ? {} : { shown };
  };
  // ⚠ ASK FIRST KEEPS THE BUILT-IN'S FLAG. A definition has no field for the mode that asks, and the
  // agent starts a profile without a `default` entry bare, on the CLI's own default, which can be a
  // mode that never asks. An override of a built-in carries the built-in's arguments for it, whatever
  // its screen rules: a CLI that does not know them fails to start, where a bare start might never ask.
  const asks = [...(builtin?.launch?.permission?.find((entry) => entry.mode === "default")?.args ?? [])];
  const manual = asks.length > 0 || permissionArgsOf(spec, "auto").length > 0 ? shownOf("default") : {};
  const permission = [
    ...(asks.length === 0 && manual.shown === undefined ? [] : [{ mode: "default", args: asks, ...manual }]),
    ...PROGRAM_PERMISSION_MODES.flatMap((mode) => {
      const args = permissionArgsOf(spec, mode);
      return args.length > 0 ? [{ mode, args, ...shownOf(mode) }] : [];
    }),
  ];
  const profile: AiProfileInput = {
    id: spec.id,
    names: spec.processNames.length > 0 ? spec.processNames : builtin?.names ?? [baseName(spec.command)],
    commands: [spec.command],
    listModels: spec.listModels.length > 0 ? spec.listModels : builtin?.listModels ?? [],
    rules: ownRules ? rulesOf(spec) : builtin?.rules ?? [],
    launch: {
      command: spec.command,
      model: spec.modelArgs,
      effort: spec.effortArgs,
      permission,
      enterDelayMs: builtin?.launch?.enterDelayMs ?? ENTER_DELAY_MS,
      paste: spec.paste,
    },
  };
  const prompt = spec.promptPattern ?? (ownRules ? undefined : builtin?.prompt);
  if (prompt !== undefined) profile.prompt = prompt;
  // The frame belongs to the built-in's prompt row: with a pattern of its own the agent types on `idle` alone.
  if (!ownRules && spec.promptPattern === undefined && builtin?.box !== undefined) profile.box = builtin.box;
  if (!ownRules && builtin?.model !== undefined) profile.model = builtin.model;
  // The warning and the folder-trust question are drawn by the CLI, like its screen: kept while
  // the built-in's screen rules are. Without them the agent never accepts either for this
  // program, which fails closed.
  if (!ownRules && builtin?.bypassWarning !== undefined) profile.bypassWarning = builtin.bypassWarning;
  if (!ownRules && builtin?.folderTrust !== undefined) profile.folderTrust = builtin.folderTrust;
  return profile;
}

/** What `agentConfig.aiProfiles` carries for a scope. */
export function agentProfilesOf(specs: readonly AiProgramSpec[]): AiProfileInput[] {
  return specs.map(profileOfSpec);
}

/**
 * Every program a scope can start, in the order an editor lists them: the built-ins
 * (each replaced in place by a definition with its id), then the scope's own by id.
 */
export function programCatalog(specs: readonly AiProgramSpec[]): ProgramCaps[] {
  const byId = new Map(specs.map((spec) => [spec.id, spec] as const));
  const known: readonly string[] = AI_PROGRAM_IDS;
  const builtins = AI_PROFILES.map((profile) => {
    const spec = byId.get(profile.id);
    if (spec) return programCapsOfSpec(spec, true, (profile.rules ?? []).some((rule) => rule.state === "idle"));
    const hints = BUILTIN_PROGRAM_HINTS[profile.id];
    return programCapsOf(profile, { source: "builtin", ...(hints?.efforts ? { efforts: hints.efforts } : {}), ...(hints?.models ? { models: hints.models } : {}) });
  });
  const custom = specs
    .filter((spec) => !builtins.some((program) => program.id === spec.id) && !known.includes(spec.id))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((spec) => programCapsOfSpec(spec, false));
  return [...builtins, ...custom];
}
