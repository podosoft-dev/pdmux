import type { AiPrograms } from "@pdmux/protocol";
import { installedPrograms } from "@pdmux/core";

/**
 * What this API process knows about each host's AI CLIs, answerable synchronously.
 *
 * WHY IN MEMORY: a workflow picks a host in the middle of a step, and the answer it
 * wants — which CLIs are installed there — arrives over the agent socket, which lives
 * in this process. `HostsService` records every value it writes or reads for a host,
 * and the agent sends its look in the `hello` of every connection, so a host that can
 * run anything right now is a host this already knows. The same single-replica premise
 * as the automation layer (docs/AUTOMATION.md §4).
 *
 * ⚠ NULL IS "UNKNOWN", NEVER "NONE". A host this process has not heard about, or whose
 * agent never looked, answers null; a host whose agent looked and found nothing answers
 * `[]`. A caller that reads null as "nothing installed" turns an old agent into a host
 * with no CLIs.
 */
export class HostAiFacts {
  private readonly programs = new Map<string, AiPrograms | null>();

  /** Record a host's last look as stored. */
  notePrograms(hostId: string, aiPrograms: AiPrograms | null | undefined): void {
    if (aiPrograms === undefined) return;
    this.programs.set(hostId, aiPrograms);
  }

  forget(hostId: string): void {
    this.programs.delete(hostId);
  }

  /** The ids of the AI CLIs installed on the host, or null when that is not known. */
  programsOf(hostId: string): string[] | null {
    return installedPrograms(this.programs.get(hostId) ?? null);
  }
}

/** The process's facts, fed by `HostsService`. */
export const hostAiFacts = new HostAiFacts();

/** The ids of the AI CLIs installed on a host (`claude`, `codex`, …), or null when unknown. */
export function programsOf(hostId: string): string[] | null {
  return hostAiFacts.programsOf(hostId);
}
