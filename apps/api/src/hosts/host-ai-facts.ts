import type { AgentUsage, AiPrograms } from "@pdmux/protocol";
import { installedPrograms, resolveAccount } from "@pdmux/core";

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
  private readonly labels = new Map<string, Record<string, string>>();
  private readonly usage = new Map<string, AgentUsage[]>();

  /** Record a host's last look as stored. */
  notePrograms(hostId: string, aiPrograms: AiPrograms | null | undefined): void {
    if (aiPrograms === undefined) return;
    this.programs.set(hostId, aiPrograms);
  }

  /** Record a host's account labels as stored. */
  noteLabels(hostId: string, labels: Record<string, string> | null | undefined): void {
    if (labels === undefined) return;
    this.labels.set(hostId, labels ?? {});
  }

  /** Record the usage report a host's latest heartbeat carried. */
  noteUsage(hostId: string, usage: AgentUsage[] | null | undefined): void {
    if (usage === undefined) return;
    this.usage.set(hostId, usage ?? []);
  }

  forget(hostId: string): void {
    this.programs.delete(hostId);
    this.labels.delete(hostId);
    this.usage.delete(hostId);
  }

  /** The ids of the AI CLIs installed on the host, or null when that is not known. */
  programsOf(hostId: string): string[] | null {
    return installedPrograms(this.programs.get(hostId) ?? null);
  }

  /**
   * The account `program` bills to on the host: the label its usage report names,
   * else the host's label for that provider, else null. The same program and label
   * on two hosts is one account (`accountKey` in `@pdmux/core`).
   */
  accountOf(hostId: string, program: string): string | null {
    return resolveAccount(program, this.usage.get(hostId) ?? [], this.labels.get(hostId) ?? {});
  }
}

/** The process's facts, fed by `HostsService`. */
export const hostAiFacts = new HostAiFacts();

/** The ids of the AI CLIs installed on a host (`claude`, `codex`, …), or null when unknown. */
export function programsOf(hostId: string): string[] | null {
  return hostAiFacts.programsOf(hostId);
}

/**
 * The account label a program bills to on a host, or null when nobody said. Pair it
 * with the program: `claude`+`work` and `codex`+`work` are different accounts.
 */
export function accountOf(hostId: string, program: string): string | null {
  return hostAiFacts.accountOf(hostId, program);
}
