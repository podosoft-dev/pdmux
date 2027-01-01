/**
 * Which hosts of a layout are gone, and which are only not listed now.
 *
 * ⚠ A HOST THAT IS MISSING FROM THE LIST IS NOT ALWAYS DELETED. The desktop app lists the hosts of what it
 * is signed in to: signed out, or in another workspace, the same account layout names hosts the list does
 * not have. A pane dropped for that was saved without it and lost on every device. So the list says what it
 * belongs to (`hostsFrom`), and a pane goes only when its host left the list it was on. A server names
 * nothing and has one list: there a missing host is a deleted one.
 */
import type { LayoutSet } from "./types";

/** What a desktop app's host list belongs to: the layout set of that moment, and the server connection. */
export interface HostsFrom {
  set: LayoutSet;
  connection: string;
}

/** `GET /hosts` of the desktop app answers with these. Absent from a server, and when the sign-in changed during the read. */
export function hostsFrom(headers: Headers): HostsFrom | null {
  const set = headers.get("x-pdmux-layout-set");
  return set === "account" || set === "signed-out" ? { set, connection: headers.get("x-pdmux-connection") ?? "" } : null;
}

/** Whether a host missing from a list `from` may be taken for a deleted one in a layout of `set`. */
export function sameSet(from: HostsFrom | null, set: LayoutSet | undefined): boolean {
  return set === undefined || from?.set === set;
}

export class ListedHosts {
  private from: HostsFrom | null = null;
  /** The last list that named itself. */
  private last: HostsFrom | null = null;
  /** The page has seen lists of more than one connection: from then on only a host it saw listed can be gone. */
  private moved = false;
  private readonly seen = new Set<string>();

  note(hosts: readonly { id: string }[], from: HostsFrom | null): void {
    this.from = from;
    if (!from) return;
    if (this.last && (this.last.set !== from.set || this.last.connection !== from.connection)) {
      this.moved = true;
      this.seen.clear();
    }
    this.last = from;
    for (const host of hosts) this.seen.add(host.id);
  }

  /** Whether the last list belongs to the layouts of `set`. */
  belongsTo(set: LayoutSet | undefined): boolean {
    return sameSet(this.from, set);
  }

  /** Whether `hostId`, missing from the last list, is gone from a layout of `set`. */
  gone(hostId: string, set: LayoutSet | undefined): boolean {
    return this.belongsTo(set) && (!this.moved || this.seen.has(hostId));
  }
}
