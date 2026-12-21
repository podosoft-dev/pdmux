import { accountKey, gaugeCell, liveUsage, resolveAccount, usageAge, type AgentUsageInput } from "@pdmux/core";

import { viewClock } from "../hosts/host-clock";
import type { HostView } from "../hosts/host-view";

/**
 * Which host a `session.pick` with `order: "mostRemaining"` tries first: the one whose account, of the AI CLI the step names,
 * has the most usage left.
 *
 * ⚠ AN ORDER, NOT A PERMISSION. It sorts what may be picked (`pick-look.ts`) and neither adds to it nor takes from it: a
 * host whose account is used up comes last and may still be taken. Within one host, and between hosts with as much left, the
 * order given stays.
 *
 * ⚠ AN OLD MEASURE COUNTS AS IT IS, and says that it is old (`stale`). A CLI's numbers are only taken anew while it
 * works: put behind the others for its age, an account that rested, the very one with the most left, would never be taken
 * and so stay old.
 */

/** What an account had left when it was last measured. */
export interface UsageLeft {
  /** Of its tightest limit, 0 to 100, as the host card draws it. */
  remainingPct: number;
  /** Which limit that is: the key its source gave it (`session`, `weekly`). */
  window: string;
  /** When it was measured, by the server's clock; null when the host did not say. */
  measuredAt: string | null;
  /** Measured longer ago than the host card shows as current (`USAGE_STALE_MS`). */
  stale: boolean;
}

interface Measure {
  left: Pick<UsageLeft, "remainingPct" | "window">;
  /** By the server's clock, in ms; the earliest there is when the host did not say. */
  at: number;
}

/**
 * Where a host nobody has a measure for stands: behind every account with something left, before one that is used up. What
 * is left is a whole number.
 */
const NOT_MEASURED = 0.5;

/**
 * The tightest of the limits a host reports, or null when it reports none.
 *
 * A limit whose reset has passed is whole again. ⚠ A REPORT WITHOUT A LIMIT IS NO MEASURE, not an account with everything
 * left: the agent sends the same row, with the present time on it, for a CLI that runs and whose numbers it cannot read.
 */
function tightest(usage: AgentUsageInput, now: number): Measure["left"] | null {
  let least: Measure["left"] | null = null;
  for (const { key, remainingPct, resetsAt } of usage.windows ?? []) {
    const { pct } = gaugeCell(remainingPct);
    if (pct === null) continue;
    const left = resetsAt && resetsAt * 1000 <= now ? 100 : pct;
    if (least === null || left < least.remainingPct) least = { remainingPct: left, window: key };
  }
  return least;
}

/** The account an AI CLI bills to on a host. */
export interface HostAccount {
  /** The same on every host that has it (`accountKey`): compare by this. */
  key: string;
  /** As this host's report, or the person who named it there, writes it. */
  label: string;
}

/**
 * What the account of `program` has left on each of an organization's hosts, as of one look at them. ⚠ IT READS THE VIEWS IT IS
 * GIVEN AND NOTHING ELSE, whatever the order of the pick: what asks for another reason than to sort asks here too.
 */
export class AccountUsage {
  private readonly byHost = new Map<string, Measure>();
  private readonly accounts = new Map<string, HostAccount>();

  /**
   * `views`: every host of the organization, those the step may not pick on too. Hosts with one account (`accountKey`) have
   * one budget, and the latest measure of it says what is left, wherever it was taken. A host whose account nobody named
   * goes by its own. `program`: null for a step that names none, of which nothing is known then.
   */
  constructor(views: readonly HostView[], program: string | null, private readonly now: number) {
    if (program === null) return;
    const latest = new Map<string, Measure>();
    for (const view of views) {
      const label = resolveAccount(program, view.usage, view.accountLabels);
      if (label) this.accounts.set(view.id, { key: accountKey(program, label), label });
      const usage = liveUsage(view.usage, view.online).find((row) => row.provider === program);
      const left = usage ? tightest(usage, now) : null;
      if (!usage || !left) continue;
      // ⚠ EACH HOST SAYS WHEN BY ITS OWN CLOCK: two of them are compared on the server's.
      const measure = { left, at: typeof usage.ts === "number" ? viewClock(view).toServer(usage.ts * 1000) : -Infinity };
      this.byHost.set(view.id, measure);
      const account = this.accounts.get(view.id)?.key;
      const before = account && latest.get(account);
      if (account && (!before || measure.at > before.at)) latest.set(account, measure);
    }
    for (const [hostId, { key }] of this.accounts) {
      const measure = latest.get(key);
      if (measure) this.byHost.set(hostId, measure);
    }
  }

  /** The account on the host; null when nobody named it, and it is then no other host's either. */
  accountOn(hostId: string): HostAccount | null {
    return this.accounts.get(hostId) ?? null;
  }

  /** What the host's account has left; null when nobody measured it. */
  leftOn(hostId: string): UsageLeft | null {
    const measure = this.byHost.get(hostId);
    if (!measure) return null;
    const known = Number.isFinite(measure.at);
    return { ...measure.left, measuredAt: known ? new Date(measure.at).toISOString() : null, stale: usageAge(measure.at / 1000, this.now).stale };
  }

  /** Sorts `candidates` in place: the most left first. */
  sort(candidates: { hostId: string }[]): void {
    const left = ({ hostId }: { hostId: string }): number => this.byHost.get(hostId)?.left.remainingPct ?? NOT_MEASURED;
    candidates.sort((a, b) => left(b) - left(a));
  }
}
