import { onMount } from "svelte";
import type { FleetScopeView, HostView } from "#lib/dashboard/types.js";
import { api } from "#lib/api.js";
import { sharingOf } from "#lib/team-shares/list-origin.js";

/**
 * The listed hosts a credential of the open scope can go to.
 *
 * With team sharing on the list also has hosts of other scopes: a team's, and my own while an organization is open. A
 * credential never reaches those. A computer the desktop app shares receives none either.
 */
export function hostsOfScope(hosts: readonly HostView[], personal: boolean | null): HostView[] {
  return hosts.filter((host) => {
    if (host.origin?.kind === "desktop") return false;
    const sharing = sharingOf(host);
    if (!sharing) return true;
    // Not known which scope is open: a host of the wrong one is refused by the server, and says so.
    return personal === null ? sharing.origin !== "team" : sharing.origin === (personal ? "personal" : "organization");
  });
}

/** Called while a component is made. */
export function scopeHosts(shell: { feed: { hosts: HostView[] } }): { readonly hosts: HostView[] } {
  let personal = $state<boolean | null>(null);
  onMount(async () => {
    if (!shell.feed.hosts.some((host) => sharingOf(host))) return;
    try {
      personal = (await api.get<FleetScopeView>("/fleet/scope")).personal;
    } catch {
      personal = null;
    }
  });
  return { get hosts() { return hostsOfScope(shell.feed.hosts, personal); } };
}
