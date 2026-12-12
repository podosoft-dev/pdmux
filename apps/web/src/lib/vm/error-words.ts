/**
 * A machine error in words: the sentence a person reads, and the code only as a detail when the
 * sentence is the generic one. Pure on purpose, so it is tested without the controller's imports.
 */
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";

export interface ErrorWords {
  text: string;
  detail: string | null;
}

export function explainVmError(
  t: Messages,
  code: string,
  options: { canManage: boolean; requestedBy?: string | null } = { canManage: false },
): ErrorWords {
  const known = t.vm.error as Record<string, string>;
  let text: string;
  if (code === "VM_OPERATION_IN_PROGRESS") {
    text = fmt(t.vm.error.VM_OPERATION_IN_PROGRESS, { name: options.requestedBy || t.vm.someone });
  } else if (code === "VM_TASK_TIMEOUT" && options.canManage) text = t.vm.error.VM_TASK_TIMEOUT_ADMIN;
  else text = known[code] ?? t.vm.error.generic;
  // A known code is already said in words; an unknown one is what support will ask for.
  return { text, detail: code in known ? null : code };
}
