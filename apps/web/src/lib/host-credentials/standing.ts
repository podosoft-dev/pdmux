/** How a credential stands on its hosts, in the one set of words every page uses. */
import { planHostCredentials, type HostCredentialList, type HostCredentialView, type PlannedCredential } from "@pdmux/core";
import type { CredentialHost } from "./delivery";

export type Standing = "stopped" | "failed" | "conflict" | "byHand" | "reenter" | "agentUpdate" | "waiting" | "old" | "withdrawing" | "overridden" | "unknown" | "withdrawn" | "applied";

/** The order they are told in: what a person has to do something about comes first. */
const ORDER: readonly Standing[] = ["stopped", "failed", "conflict", "byHand", "reenter", "agentUpdate", "waiting", "old", "withdrawing", "overridden", "unknown", "withdrawn", "applied"];
const NEEDS_SOMEBODY = new Set<Standing>(["stopped", "failed", "conflict", "byHand", "reenter"]);

/** `state` is an open list, so what a later server or agent says is `unknown` and not taken for applied. */
export function standingOf(host: Pick<CredentialHost, "state" | "code" | "applied">, unreadable = false): Standing {
  // The host is sent nothing until a person says so, whether this one is given or taken away.
  if (host.code === "CREDENTIAL_HELD_UNKNOWN") return "stopped";
  if (host.code === "CREDENTIAL_FILE_CHANGED") return "byHand";
  // Taking a value away does not need the stored one.
  if (host.state === "withdrawing") return "withdrawing";
  if (host.state === "removed" || host.state === "withdrawn") return "withdrawn";
  if (host.state === "overridden") return "overridden";
  if (host.state === "conflict" || host.code === "CREDENTIAL_CONFLICT") return "conflict";
  if (unreadable || host.code === "CREDENTIAL_UNREADABLE") return "reenter";
  if (host.code === "AGENT_UPDATE_REQUIRED") return "agentUpdate";
  if (host.state === "failed") return "failed";
  if (host.state === "applied") return host.applied === "old" ? "old" : "applied";
  if (host.state === "waiting") return host.applied === "old" ? "old" : "waiting";
  return "unknown";
}

export function standingTone(standing: Standing): string {
  if (NEEDS_SOMEBODY.has(standing)) return "text-status-danger";
  return standing === "agentUpdate" ? "text-status-warning" : standing === "applied" ? "text-foreground" : "text-muted-foreground";
}

/** The hosts by standing, the ones to look at first. Empty for a credential that goes nowhere. */
export function standings(hosts: readonly CredentialHost[], unreadable = false): { standing: Standing; count: number }[] {
  const all = hosts.map((host) => standingOf(host, unreadable));
  return ORDER.map((standing) => ({ standing, count: all.filter((one) => one === standing).length })).filter(({ count }) => count > 0);
}

/** The hosts with the ones to look at first, otherwise in the order they came: one that failed is not the thirtieth line. */
export function byStanding<T extends CredentialHost>(hosts: readonly T[], unreadable = false): T[] {
  const place = (host: T): number => ORDER.indexOf(standingOf(host, unreadable));
  return [...hosts].sort((a, b) => place(a) - place(b));
}

/** Whether a change is still under way, so the page asks again. */
export function unsettled(list: HostCredentialList): boolean {
  return [...list.credentials.flatMap(({ hosts }) => hosts), ...list.withdrawing.flatMap(({ hosts }) => hosts)].some(({ state }) => state === "waiting" || state === "withdrawing");
}

/** Whether asking the host once more can change anything. The rest needs another credential, another agent or a person at the host. */
export function sendable(host: CredentialHost, unreadable = false): boolean {
  // A removal under way needs no help. One that did not work is not tried for ever.
  if (host.state === "withdrawing") return host.code !== null;
  return ["stopped", "failed", "waiting", "old", "unknown"].includes(standingOf(host, unreadable));
}

/** Whether a host may have the value: it confirmed one, or one was on its way when this was read. */
function mayHold(host: CredentialHost, connected: boolean): boolean {
  if (host.applied !== "none" || host.state === "withdrawing" || host.state === "failed") return true;
  return host.state === "waiting" && connected;
}

/** What withdrawing a credential does: at once, later, and not at all. `sessions` is 0 when no host said it has any. */
export function withdrawal(hosts: readonly CredentialHost[], connected: ReadonlySet<string>): { now: number; later: number; sessions: number } {
  const holding = hosts.filter((host) => mayHold(host, connected.has(host.hostId)));
  const now = holding.filter(({ hostId }) => connected.has(hostId)).length;
  const sessions = holding.reduce((sum, { sessions: open }) => sum + (open ? open.old + open.current : 0), 0);
  return { now, later: holding.length - now, sessions };
}

/** What a host would newly get with these tags, and what would newly clash there. `hostId` is null for a host that is being made. */
export function grantedBy(credentials: readonly HostCredentialView[], hostId: string | null, before: readonly string[], after: readonly string[]): { given: string[]; clashing: string[] } {
  const plan = (tags: readonly string[]): Map<string, string> => {
    const id = hostId ?? "";
    const assigned = planHostCredentials(credentials as readonly PlannedCredential[], [{ id, tags, eligible: true }]).get(id) ?? [];
    return new Map(assigned.map(({ credentialId, outcome }) => [credentialId, outcome]));
  };
  const [was, will] = [plan(before), plan(after)];
  const newly = (outcome: string): string[] => credentials.filter(({ id }) => will.get(id) === outcome && was.get(id) !== outcome).map(({ name }) => name);
  return { given: newly("deliver"), clashing: newly("conflict") };
}
