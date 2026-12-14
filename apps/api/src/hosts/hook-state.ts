import type { HookState } from "@pdmux/protocol";

/**
 * What the agent writes in a hook program's `id` and `version`: letters, digits,
 * dot, plus, hyphen and underscore. A program id is a CLI's name and a version is
 * what the CLI printed, trimmed to its version word, so anything else did not come
 * from this agent's code.
 */
const HOOK_WORD = /^[A-Za-z0-9._+-]+$/;

/**
 * The reading to keep. A program whose `id` or `version` holds anything but those
 * characters is dropped, and only that program: the rest of the heartbeat, and the
 * other programs in the reading, are kept. The words end up in the dashboard and in
 * an automation client's context, so they are not taken on trust.
 */
export function sanitizeHookState(reading: HookState): HookState {
  return {
    ...reading,
    programs: reading.programs.filter(
      (program) => HOOK_WORD.test(program.id) && (program.version === null || HOOK_WORD.test(program.version)),
    ),
  };
}
