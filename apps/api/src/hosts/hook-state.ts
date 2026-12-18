import { hookAccount, hookBinary } from "@pdmux/core";
import type { HookState } from "@pdmux/protocol";

/**
 * What the agent writes in a hook program's `id` and `version`: letters, digits,
 * dot, plus, hyphen and underscore. A program id is a CLI's name and a version is
 * what the CLI printed, trimmed to its version word, so anything else did not come
 * from this agent's code.
 */
const HOOK_WORD = /^[A-Za-z0-9._+-]+$/;

/** A `by` or `reason` code: lower-case words and hyphens. */
const HOOK_CODE = /^[a-z][a-z0-9-]*$/;

/**
 * The reading to keep. A program whose `id` or `version` holds anything but those
 * characters is dropped, and only that program: the rest of the heartbeat, and the
 * other programs in the reading, are kept. The words end up in the dashboard and in
 * an automation client's context, so they are not taken on trust.
 */
export function sanitizeHookState(reading: HookState): HookState {
  const { bin, user, ...rest } = reading;
  return {
    ...rest,
    // ⚠ A person pastes `bin` into a shell: only an absolute path with no control or format character is kept,
    // and the command quotes it (`@pdmux/core` hookCommandLine). `user` is shown beside it, never run.
    ...(hookBinary(bin) !== null ? { bin } : {}),
    ...(hookAccount(user) !== null ? { user } : {}),
    programs: reading.programs
      .filter((program) => HOOK_WORD.test(program.id) && (program.version === null || HOOK_WORD.test(program.version)))
      .map(({ by, reason, ...program }) => ({
        ...program,
        // `by` and `reason` are data from a host: a word of plain characters or nothing, so a reader
        // never has to wonder what it is looking at. Which sentence one selects is the reader's.
        ...(by !== undefined && HOOK_CODE.test(by) ? { by } : {}),
        ...(reason !== undefined && HOOK_CODE.test(reason) ? { reason } : {}),
      })),
  };
}
