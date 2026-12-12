import type { ActivityView } from "@pdmux/core";

/**
 * Where a session stands for the person looking at it (2026-12 redesign, B): it needs them, it is
 * working, it finished (an AI that is waiting for the next prompt), or it is idle (a shell, a
 * program, or nothing reported). The phone's home groups by this and the session sheet labels by it.
 */
export type SessionPhase = "needs" | "working" | "done" | "idle";

export const SESSION_PHASES: readonly SessionPhase[] = ["needs", "working", "done", "idle"];

export function sessionPhase(activity: ActivityView | null | undefined): SessionPhase {
  switch (activity?.tone) {
    case "attention":
      return "needs";
    case "working":
    case "typing":
      return "working";
    case "ready":
      return "done";
    default:
      return "idle";
  }
}
