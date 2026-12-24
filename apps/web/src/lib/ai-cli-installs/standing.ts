/** How an AI CLI stands on its hosts, in the one set of words the page uses. */
import type { AiCliHostView, AiCliInstallList } from "@pdmux/core";

/** The order they are told in: what a person has to do something about comes first. */
const ORDER = ["failed", "agentUpdate", "retrying", "waiting", "downloading", "removing", "unknown", "installed"] as const;
export type AiCliStanding = (typeof ORDER)[number];

const SAME = ["installed", "downloading", "waiting", "removing"] as const;

/** `state` is an open list, so what a later server or agent says is `unknown` and not taken for installed. */
export function standingOf(host: Pick<AiCliHostView, "state" | "code" | "nextTryAt">): AiCliStanding {
  if (host.code === "AGENT_UPDATE_REQUIRED") return "agentUpdate";
  if (host.state === "failed") return host.nextTryAt === null ? "failed" : "retrying";
  return SAME.find((one) => one === host.state) ?? "unknown";
}

export function standingTone(standing: AiCliStanding): string {
  if (standing === "failed") return "text-status-danger";
  if (standing === "agentUpdate" || standing === "retrying") return "text-status-warning";
  return standing === "installed" ? "text-foreground" : "text-muted-foreground";
}

/** The hosts by standing, the ones to look at first. */
export function standings(hosts: readonly AiCliHostView[]): { standing: AiCliStanding; count: number }[] {
  const all = hosts.map(standingOf);
  return ORDER.map((standing) => ({ standing, count: all.filter((one) => one === standing).length })).filter(({ count }) => count > 0);
}

/** The ones to look at first, otherwise in the order they came: the one that failed is not the thirtieth line. */
export function byStanding(hosts: readonly AiCliHostView[]): AiCliHostView[] {
  const place = (host: AiCliHostView): number => ORDER.indexOf(standingOf(host));
  return [...hosts].sort((a, b) => place(a) - place(b));
}

/** After an install the CLI is asked whether it is signed in, and the answer takes a moment. */
const SIGN_IN_MS = 60_000;

/** Whether something is still under way, so the page asks again. A host that has to be updated first is not. */
export function unsettled(list: AiCliInstallList, now: number): boolean {
  return [...list.installs, ...list.removing].flatMap(({ hosts }) => hosts).some((host) => {
    const standing = standingOf(host);
    if (standing === "installed") return host.signedIn === null && host.changedAt !== null && Math.abs(now - Date.parse(host.changedAt)) < SIGN_IN_MS;
    return standing !== "failed" && standing !== "agentUpdate" && standing !== "unknown";
  });
}

/** What giving a CLI up does: hosts that remove it at once, and those that do when they connect again. */
export function removal(hosts: readonly AiCliHostView[], connected: ReadonlySet<string>): { now: number; later: number } {
  // Nothing was ever fetched there, so there is nothing to remove.
  const having = hosts.filter((host) => host.version !== null || host.tries > 0);
  const now = having.filter(({ hostId }) => connected.has(hostId)).length;
  return { now, later: having.length - now };
}
