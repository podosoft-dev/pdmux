/**
 * Which hosts of a layout are gone, and which are only not listed now.
 *
 * ⚠ A HOST THAT IS MISSING FROM THE LIST IS NOT ALWAYS DELETED. A person's layouts hold panes of every
 * organization they are in, and the list is one organization's: another one active (also by another tab), or a
 * desktop app signed out, and the same layout names hosts the list does not have. A pane dropped for that was
 * saved without it and lost on every device. So the list says what it belongs to (`hostsFrom`), and the saved
 * layouts come with what the server says of their hosts that are somewhere else (`ElsewhereHosts`).
 */
import type { ElsewhereHosts, LayoutSet, PrefsView } from "./types";

/** What a host list belongs to: on a desktop app the layout set of that moment, and the connection or organization. */
export interface HostsFrom {
  set?: LayoutSet;
  connection: string;
}

const isLayoutSet = (set: string | null): set is LayoutSet => set === "account" || set === "signed-out" || set?.startsWith("account:") === true;

/** `GET /hosts` answers with these. Absent from a server before them, and when a desktop's sign-in changed during the read. */
export function hostsFrom(headers: Headers): HostsFrom | null {
  const set = headers.get("x-pdmux-layout-set");
  const connection = headers.get("x-pdmux-connection");
  if (isLayoutSet(set)) return { set, connection: connection ?? "" };
  return connection === null ? null : { connection };
}

/** Whether a host missing from a list `from` may be taken for a deleted one in a layout of `set`. */
export function sameSet(from: HostsFrom | null, set: LayoutSet | undefined): boolean {
  return set === undefined || from?.set === set;
}

function paneHosts(prefs: PrefsView): string[] {
  return prefs.layouts.flatMap(({ payload }) => {
    const slots = (payload as { slots?: unknown } | null)?.slots;
    return Array.isArray(slots) ? slots.flatMap((slot: { hostId?: unknown } | null) => (typeof slot?.hostId === "string" ? [slot.hostId] : [])) : [];
  });
}

export class ListedHosts {
  /** What the last read of the layouts said: `kept` are elsewhere or unknown, `asked` are all it was asked about. */
  private said: { connection: string; kept: ReadonlySet<string>; asked: Set<string> } | null = null;
  private from: HostsFrom | null = null;
  private now: ReadonlySet<string> = new Set();
  private readonly removed = new Set<string>();
  /** The last list that named itself. */
  private last: HostsFrom | null = null;
  /** The page has seen lists of more than one connection: from then on only a host it saw listed can be gone. */
  private moved = false;
  private readonly seen = new Set<string>();

  note(hosts: readonly { id: string }[], from: HostsFrom | null): void {
    this.from = from;
    this.now = new Set(hosts.map((host) => host.id));
    this.forgetListed();
    if (!from) return;
    if (this.last && (this.last.set !== from.set || this.last.connection !== from.connection)) {
      this.moved = true;
      this.seen.clear();
    }
    this.last = from;
    for (const host of hosts) this.seen.add(host.id);
  }

  /** What a read of the layouts said of their hosts that are not listed. */
  noteLayouts(prefs: PrefsView | undefined): void {
    const view: ElsewhereHosts | undefined = prefs?.elsewhere;
    this.said = prefs && view ? { connection: view.connection, kept: new Set([...view.hosts.map((host) => host.id), ...(view.unsure ?? [])]), asked: new Set(paneHosts(prefs)) } : null;
    this.forgetListed();
  }

  /** "Not elsewhere" says nothing about a host that was listed: when it leaves the list, it may have moved. */
  private forgetListed(): void {
    for (const id of this.now) this.said?.asked.delete(id);
  }

  /** The person deleted this host here. */
  noteRemoved(hostId: string): void {
    this.removed.add(hostId);
  }

  /** Whether the last list belongs to the layouts of `set`. */
  belongsTo(set: LayoutSet | undefined): boolean {
    return sameSet(this.from, set);
  }

  /** On a server, the active organization is another one than when the layouts were read. */
  organizationMoved(): boolean {
    return this.said !== null && this.from !== null && this.from.set === undefined && this.from.connection !== this.said.connection;
  }

  /** Whether `hostId`, missing from the last list, is gone from a layout of `set`. */
  gone(hostId: string, set: LayoutSet | undefined): boolean {
    if (!this.belongsTo(set)) return false;
    if (this.removed.has(hostId)) return true;
    // ⚠ ONLY WHAT THE SERVER WAS ASKED ABOUT: a pane added here and not saved yet is in no layout it read. And not
    // when the two reads were made on different connections (a switch between them): the next ones decide.
    if (this.said) return this.said.connection === this.from?.connection && this.said.asked.has(hostId) && !this.said.kept.has(hostId);
    return !this.moved || this.seen.has(hostId);
  }
}
