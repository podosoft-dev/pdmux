import { aiStartBlocked, COMMAND_ARG_MAX, LOOK_CLOSE_PCT, LOOK_HOSTS_MAX, LOOK_UNCLEAR, lookBranch, textLength, type LookBranch, type LookUnclear } from "@pdmux/core";

import type { AccountUsage, UsageLeft } from "./host-usage";
import { shown, type HostInReach } from "./pick-look";

/**
 * `session.look`: what a later `session.pick` would find now, and whether the host it would try first is plain. Which hosts
 * those are and in which order is the pick's own answer (`pick-look.ts`); here is only what is said of them.
 *
 * ⚠ IT READS WHAT IT IS GIVEN AND NOTHING ELSE. No lease, no slot, no turn of a host is taken for a look.
 */

/** A host with a session to take, as a script, a judge and the run's page read it. A type, not an interface: it is kept as plain JSON. */
export type LookedHost = {
  hostId: string;
  hostLabel: string;
  tags: string[];
  /** How many of its sessions are free, with those `keepFree` leaves to people. */
  freeSessions: number;
  /** The account the pick's AI CLI bills to there; null when nobody named it, or the pick names no CLI. */
  account: string | null;
  usage: UsageLeft | null;
  load1: number | null;
  cores: number | null;
  cpuPct: number | null;
  memPct: number | null;
  /** Why an AI CLI would not be started there now (`aiStartBlocked`). */
  blocked: ReturnType<typeof aiStartBlocked>;
};

export type LookOutput = {
  hosts: LookedHost[];
  /** How many hosts have a session to take, those not listed too. */
  count: number;
  unclear: LookUnclear[];
  /** How many of them are not listed; left out when all are. */
  hostsMore?: number;
};

export interface LookAt {
  /** The pick's candidates in the order it would try them (`orderCandidates`). */
  candidates: readonly { hostId: string }[];
  reach: readonly HostInReach[];
  accounts: AccountUsage;
  coresOf: (hostId: string) => number | null;
}

/** What a `session.look` with `config` says. */
export function lookAtHosts(config: Record<string, unknown>, at: LookAt): { branch: LookBranch; output: LookOutput } {
  const byId = new Map(at.reach.map((host) => [host.view.id, host] as const));
  const all = [...new Set(at.candidates.map(({ hostId }) => hostId))].flatMap((hostId) => {
    const host = byId.get(hostId);
    return host ? [hostLooked(host, at)] : [];
  });
  // ⚠ DECIDED ON ALL OF THEM, then cut: what does not fit the list still counts.
  const unclear = unclearOf(all, config, at.accounts);
  const hosts = fitting(all);
  return {
    branch: lookBranch(all.length, unclear),
    output: { hosts, count: all.length, unclear, ...(all.length > hosts.length ? { hostsMore: all.length - hosts.length } : {}) },
  };
}

function hostLooked({ view, free }: HostInReach, { accounts, coresOf }: LookAt): LookedHost {
  const load = { load1: view.resource?.load1 ?? null, cores: coresOf(view.id), cpuPct: view.resource?.cpuPct ?? null, memPct: view.resource?.memPct ?? null };
  const account = accounts.accountOn(view.id);
  return {
    hostId: view.id,
    hostLabel: shown(view.label),
    tags: view.tags.map(shown),
    freeSessions: free,
    account: account ? shown(account.label) : null,
    usage: accounts.leftOn(view.id),
    ...load,
    blocked: aiStartBlocked(load),
  };
}

/** Why the first of `hosts` is not plainly the one to take, of the reasons `config` counts. With one host there is nothing to choose. */
function unclearOf(hosts: readonly LookedHost[], config: Record<string, unknown>, accounts: AccountUsage): LookUnclear[] {
  const [first, ...others] = hosts;
  if (!first || others.length === 0) return [];
  const counts: readonly unknown[] = Array.isArray(config.unclearWhen) ? config.unclearWhen : LOOK_UNCLEAR;
  const closePct = typeof config.closePct === "number" ? config.closePct : LOOK_CLOSE_PCT.default;
  const own = accounts.accountOn(first.hostId)?.key;
  // An account nobody named is no other host's either, so such a host always counts as another.
  const next = others.find(({ hostId }) => own === undefined || accounts.accountOn(hostId)?.key !== own);
  const holds: Record<LookUnclear, boolean> = {
    unknown: first.usage === null || first.usage.stale,
    close: first.usage !== null && next?.usage != null && Math.abs(first.usage.remainingPct - next.usage.remainingPct) <= closePct,
    busy: first.blocked !== null,
  };
  return LOOK_UNCLEAR.filter((reason) => counts.includes(reason) && holds[reason]);
}

/**
 * The first of `hosts`, as many as are listed. ⚠ THE WHOLE LIST FITS ONE ARGUMENT OF A COMMAND: that is how a script gets it, and
 * one over the limit is not sent at all (`SETTING_TOO_LONG`). The first is listed whatever its length.
 */
function fitting(hosts: readonly LookedHost[]): LookedHost[] {
  let length = "[]".length;
  const over = hosts.slice(0, LOOK_HOSTS_MAX).findIndex((host, index) => {
    length += textLength(JSON.stringify(host)) + (index === 0 ? 0 : ",".length);
    return index > 0 && length > COMMAND_ARG_MAX;
  });
  return hosts.slice(0, over === -1 ? LOOK_HOSTS_MAX : over);
}
