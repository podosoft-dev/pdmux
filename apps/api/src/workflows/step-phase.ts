import type { StepState } from "@pdmux/core";

/** A step's row as the frontier functions read it. */
export function phaseOf(status: string): StepState["phase"] {
  switch (status) {
    case "succeeded":
      return "succeeded";
    case "skipped":
      return "skipped";
    case "failed":
    case "cancelled":
      return "failed";
    case "needs-attention":
      return "paused";
    default:
      return "active";
  }
}
