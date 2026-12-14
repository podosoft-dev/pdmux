import type { LucideIcon } from "@lucide/svelte";
import BanIcon from "@lucide/svelte/icons/ban";
import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
import CircleDashedIcon from "@lucide/svelte/icons/circle-dashed";
import CirclePauseIcon from "@lucide/svelte/icons/circle-pause";
import HandHelpingIcon from "@lucide/svelte/icons/hand-helping";
import CircleXIcon from "@lucide/svelte/icons/circle-x";
import ClockIcon from "@lucide/svelte/icons/clock";
import HourglassIcon from "@lucide/svelte/icons/hourglass";
import LoaderCircleIcon from "@lucide/svelte/icons/loader-circle";
import RepeatIcon from "@lucide/svelte/icons/repeat";
import SkipForwardIcon from "@lucide/svelte/icons/skip-forward";
import UserCheckIcon from "@lucide/svelte/icons/user-check";

/**
 * One icon per run or step status, beside the word — never instead of it ([TC-PDWEB-061]).
 *
 * A run and a step share one vocabulary where they share a status, so "failed" looks the same
 * on the list, the status board, the run page and a step. `pending` is a run waiting for an
 * answer, drawn as the approval node is (`node-icons.ts`). An unknown status gets the quiet
 * dashed circle rather than nothing, so a new server status still lines up with the rest.
 */
const STATUS_ICONS: Readonly<Record<string, LucideIcon>> = {
  pending: UserCheckIcon,
  queued: ClockIcon,
  running: LoaderCircleIcon,
  waiting: HourglassIcon,
  "needs-attention": CircleAlertIcon,
  succeeded: CircleCheckIcon,
  failed: CircleXIcon,
  cancelled: BanIcon,
  skipped: SkipForwardIcon,
  paused: CirclePauseIcon,
  // Drawn as the hand-over node is (`node-icons.ts`).
  "handed-over": HandHelpingIcon,
  // A repeat group that left by its out-of-passes branch: the group's own icon, not a tick.
  "out-of-passes": RepeatIcon,
};

export function statusIcon(status: string): LucideIcon {
  return STATUS_ICONS[status] ?? CircleDashedIcon;
}
