import { And, LessThanOrEqual, MoreThan, type Repository } from "typeorm";
import type { Host } from "../hosts/host.entity";
import { fill, noticeText } from "./notice-copy";
import type { PdmuxNotices } from "./pdmux-notices";

/** The `JobQueue` job that looks for hosts that went quiet, and its schedule's id. */
export const HOST_OFFLINE_JOB = "pdmux.notify.host-offline";
export const HOST_OFFLINE_EVERY_MS = 60_000;

export interface HostOfflineOptions {
  /** Silence, in seconds, after which a host is reported offline. */
  afterSec: number;
  /** Whether the agent holds a socket to this process right now. */
  isConnected: (hostId: string) => boolean;
  now?: () => number;
}

/**
 * Reports `host.offline` once when a host has sent nothing for `afterSec`.
 *
 * ONCE WITHOUT A COLUMN: each sweep looks only at the hosts whose last report crossed
 * the line since the previous sweep — `lastSeenAt` in `(previous cutoff, this cutoff]`.
 * The windows are contiguous, so a host that stays away is in exactly one of them, and
 * a host that comes back and leaves again crosses the line again, which is a new
 * outage. What this gives up: a host that crossed the line while no API process ran is
 * not reported. That is also what keeps an API restart from reporting every host at
 * once — the agents all look silent until they reconnect a few seconds later.
 */
export class HostOfflineNotices {
  private previousCutoff: number | null = null;
  private readonly now: () => number;

  constructor(
    private readonly hosts: Pick<Repository<Host>, "find">,
    private readonly notices: Pick<PdmuxNotices, "emit">,
    private readonly options: HostOfflineOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  async sweep(): Promise<number> {
    const cutoff = this.now() - this.options.afterSec * 1000;
    // The first sweep of a process looks back one interval, as if it had run before.
    const since = this.previousCutoff ?? cutoff - HOST_OFFLINE_EVERY_MS;
    this.previousCutoff = cutoff;
    if (since >= cutoff) return 0;
    const quiet = await this.hosts.find({
      where: { enabled: true, lastSeenAt: And(MoreThan(new Date(since)), LessThanOrEqual(new Date(cutoff))) },
      select: { id: true, label: true, lastSeenAt: true, organizationId: true },
    });
    let sent = 0;
    for (const host of quiet) {
      if (this.options.isConnected(host.id) || !host.lastSeenAt) continue;
      const values = { host: host.label, minutes: Math.round(this.options.afterSec / 60) };
      await this.notices.emit({
        event: "host.offline",
        // No clock time: the reader's time zone is not known here, and "for N min" says it.
        ...noticeText(({ host: { offline } }) => ({ title: fill(offline.title, values), message: fill(offline.message, values) })),
        path: "/",
        dedupeKey: `host.offline:${host.id}:${host.lastSeenAt.getTime()}`,
        subject: { organizationId: host.organizationId, host: { id: host.id, label: host.label }, lastSeenAt: host.lastSeenAt.toISOString() },
      });
      sent += 1;
    }
    return sent;
  }
}
