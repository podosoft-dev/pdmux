/**
 * The last name each host had while it was listed.
 *
 * A pane outlives its host's place in the list: when a team share ends, the host leaves the person's
 * list at the next read while the pane stays open to say why it closed. Its head then showed the host's
 * id, which names nothing to a person. Kept for as long as the screen is open, not across a reload: a
 * reload drops the pane with its host.
 */
export class HostNames {
	private readonly known = new Map<string, string>();

	/** Notes the names `hosts` holds now and returns the lookup: the listed name, else the last one, else the id. */
	read(hosts: readonly { id: string; name: string }[]): (hostId: string) => string {
		for (const host of hosts) this.known.set(host.id, host.name);
		const names = new Map(this.known);
		return (hostId) => names.get(hostId) ?? hostId;
	}
}
