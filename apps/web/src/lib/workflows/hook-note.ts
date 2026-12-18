import { aiProgramName, hookEventWords, type StepHookNote } from "@pdmux/core";
import { hooksCardHref } from "#lib/hosts/hook-words.js";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";

type HookNoteCopy = Messages["workflows"]["runView"]["hookNote"];

export interface HookNoteView {
  /** One sentence: the state, what the missing hooks report, and what the step falls back on. */
  text: string;
  /** The host screen's hooks card: the agent installs hooks itself, and the card says where they stand and what to run.
   *  Null for a reader the workflow is shared with: the run read carries no host id, and the host is not theirs to fix. */
  hostHref: string | null;
}

/**
 * The quiet line a run step shows when its host's hooks were behind as it began
 * (`hookNote`, docs/AUTOMATION.md section 2.2). Null when the step recorded nothing. The
 * missing events are the ones the agent named; without names the line says the counts only.
 */
export function hookNoteView(note: (StepHookNote & { hostId?: string | null }) | null | undefined, copy: HookNoteCopy): HookNoteView | null {
  if (!note) return null;
  const program = aiProgramName(note.program);
  const parts: string[] = [];
  parts.push(
    note.state === "absent" || note.found === null || note.expected === null
      ? fmt(copy.absent, { program })
      : fmt(copy.partial, { program, found: note.found, expected: note.expected }),
  );
  const words = note.state === "partial" ? hookEventWords(note.missing) : [];
  if (words.length > 0) parts.push(fmt(copy.missing, { events: words.map((word) => copy.events[word]).join(", ") }));
  for (const fallback of note.fallbacks) parts.push(fmt(copy.fallbacks[fallback.code], { program, seconds: fallback.seconds ?? 0 }));
  return { text: parts.join(" "), hostHref: typeof note.hostId === "string" ? hooksCardHref(note.hostId) : null };
}
