import type { LucideIcon } from "@lucide/svelte";
import BotIcon from "@lucide/svelte/icons/bot";
import EyeOffIcon from "@lucide/svelte/icons/eye-off";
import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
import UserIcon from "@lucide/svelte/icons/user";
import WorkflowIcon from "@lucide/svelte/icons/workflow";
import type { NoteEnd } from "./types";

const ICONS = { person: UserIcon, run: WorkflowIcon, pdmux: BotIcon } as const;

/** What an end is: a session, one that cannot be seen, a person, a run or pdmux. */
export function endIcon(end: NoteEnd): LucideIcon {
  if (end.kind !== "session") return ICONS[end.kind];
  return end.hidden ? EyeOffIcon : SquareTerminalIcon;
}
