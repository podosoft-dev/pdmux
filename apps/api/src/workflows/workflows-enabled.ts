import { readAppSettings } from "../auth/db";

/**
 * May workflows run at all? The `workflowsEnabled` app flag.
 *
 * Read through a pool query rather than the settings service for the reason
 * `automation/automation-enabled.ts` gives: that service caches per process, and a
 * switch that works on one replica is not a switch.
 *
 * ⚠ IT FAILS CLOSED. A workflow acts on hosts as its owner without anybody watching;
 * a settings read that failed is not permission to start the next step.
 */
const TTL_MS = 3_000;

let cached = false;
let fetchedAt = 0;

export type WorkflowsEnabled = () => Promise<boolean>;

export async function workflowsEnabled(): Promise<boolean> {
  if (Date.now() - fetchedAt < TTL_MS) return cached;
  try {
    const rows = await readAppSettings();
    // A missing row is the shipped default: off.
    cached = rows.find((candidate) => candidate.key === "workflowsEnabled")?.value === "true";
  } catch {
    cached = false;
  }
  fetchedAt = Date.now();
  return cached;
}

/** For specs: the cache is module state, and a test must not inherit another's. */
export function resetWorkflowsEnabledCache(): void {
  cached = false;
  fetchedAt = 0;
}
