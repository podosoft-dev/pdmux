/**
 * How many times one host may do something in a sliding window.
 *
 * KEYED BY HOST, NOT BY ADDRESS: the address is whatever the last proxy hop put in a
 * header, and several hosts legitimately share one NAT. The host id is established by
 * the token, so the budget is spent by the party that actually owns it.
 */
export class HostBudget {
  private readonly recent = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Records the attempt and says whether it is within budget. */
  allow(hostId: string, now: number): boolean {
    const since = now - this.windowMs;
    // Pruning every host (not just this one) on each call keeps the map bounded
    // by the number of hosts that acted recently rather than by the number of
    // host ids ever seen — this object lives as long as the process.
    for (const [key, stamps] of this.recent) {
      const live = stamps.filter((stamp) => stamp > since);
      if (live.length === 0) this.recent.delete(key);
      else this.recent.set(key, live);
    }
    const stamps = this.recent.get(hostId) ?? [];
    if (stamps.length >= this.limit) return false;
    stamps.push(now);
    this.recent.set(hostId, stamps);
    return true;
  }
}
