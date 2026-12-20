/**
 * A host's clock beside the server's, at one of its reports.
 *
 * ⚠ EVERY TIME IN A SESSION'S ACTIVITY IS THE HOST'S, and a host's clock can be minutes off. "Two minutes ago" is therefore
 * asked of the host's own "now", and a time that has to stand beside the server's (a note's, a wake's) is moved over first.
 */
export interface HostClock {
  /** When the host made the report, by its own clock, in ms. Its whole second: up to one early. */
  now: number;
  /** A time of the host's, in ms, as the server's clock has it. A report takes a moment to arrive, so up to that much late. */
  toServer(hostMs: number): number;
}

/** `reportedAt`: the report's own time (`heartbeat.ts`), in epoch seconds; `receivedAt`: when the server got it, in ms. */
export function hostClock(reportedAt: number, receivedAt: number): HostClock {
  const now = reportedAt * 1000;
  return { now, toServer: (hostMs) => hostMs + receivedAt - now };
}
