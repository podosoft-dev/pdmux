/**
 * A host's clock beside the server's.
 *
 * ⚠ EVERY TIME A HOST REPORTS IS BY ITS OWN CLOCK (a session's `since`, `humanInputAt`, `humanAnswerAt`, `lastOutputAt`), and
 * that clock can be minutes off. Compared with the server's as it stands, a person's typing reads as from before a lease
 * taken ahead of it, and automation types over them. "How long ago" is therefore asked of the host's own "now", and
 * where one of the server's times stands on the other side, it is moved over first, at the comparison: what is stored
 * stays in the clock it was written by (a lease's `createdAt` the server's, its `intervenedAt` and `acknowledgedAt` the host's).
 *
 * ⚠ TWO OF THE HOST'S OWN TIMES ARE COMPARED AS THEY ARE.
 */
export interface HostClock {
  /** A time of the host's, in ms, as the server's clock has it. Up to a second, and the report's trip, late. */
  toServer(hostMs: number): number;
  /** A time of the server's, in ms, as the host's clock had it. Up to that much early. */
  toHost(serverMs: number): number;
}

/** The same at one report. */
export interface ReportClock extends HostClock {
  /** When the host made the report, by its own clock, in ms. Its whole second: up to one early. */
  now: number;
}

/**
 * Clocks no further apart than this are taken for one, and every time stands as it is. A report names its whole second and
 * takes a moment to arrive, so clocks that agree look up to this far apart as well; moved by that, the idle prompt from a
 * second before a request would pass for its answer.
 */
export const SAME_CLOCK_MS = 2_000;

/** How far the host's clock is behind the server's, in ms (negative: ahead of it); 0 for clocks no further apart than `same`. */
export function clockBehind(reportedAt: number, receivedAt: number, same = SAME_CLOCK_MS): number {
  const behind = receivedAt - reportedAt * 1000;
  return Math.abs(behind) <= same ? 0 : behind;
}

function clockOf(behind: number): HostClock {
  return { toServer: (hostMs) => hostMs + behind, toHost: (serverMs) => serverMs - behind };
}

/** `reportedAt`: the report's own time (`heartbeat.ts`), in epoch seconds; `receivedAt`: when the server got it, in ms. */
export function hostClock(reportedAt: number, receivedAt: number): ReportClock {
  return { now: reportedAt * 1000, ...clockOf(clockBehind(reportedAt, receivedAt)) };
}

/** The clock of a host as its view has it (`HostView`). A host that never reported is taken to have the server's. */
export function viewClock(view: { clockBehindMs?: number | null }): HostClock {
  return clockOf(view.clockBehindMs ?? 0);
}

/** How many of a host's last reports say how far its clock is off. */
const READINGS = 3;

/**
 * How far each host's clock is behind, by its last few reports.
 *
 * ⚠ A REPORT THAT TOOK LONG TO ARRIVE LOOKS LIKE A CLOCK THAT IS BEHIND, and the one report cannot tell which it is. A trip only
 * ever adds, so the smallest of the last readings is the nearest. A clock set forward is the smallest at once; one
 * set back shows as a report made before the one it follows, and the readings start over.
 *
 * In memory, like the time of the last report (`HostsService.heartbeatReceivedAt`).
 */
export class HostClocks {
  private readonly readings = new Map<string, { reportedAt: number; receivedAt: number }[]>();

  note(hostId: string, reportedAt: number, receivedAt: number): void {
    const before = this.readings.get(hostId) ?? [];
    const setBack = reportedAt < (before.at(-1)?.reportedAt ?? 0);
    this.readings.set(hostId, [...(setBack ? [] : before), { reportedAt, receivedAt }].slice(-READINGS));
  }

  /** In ms, as `clockBehind`; null for a host that has not reported to this process. */
  behind(hostId: string): number | null {
    const readings = this.readings.get(hostId);
    if (!readings) return null;
    const [nearest] = [...readings].sort((a, b) => a.receivedAt - a.reportedAt * 1000 - (b.receivedAt - b.reportedAt * 1000));
    return nearest ? clockBehind(nearest.reportedAt, nearest.receivedAt) : null;
  }
}
