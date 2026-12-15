import { defaultLayout, normalizeLayout, type GridHost, type TerminalLayout } from "@pdmux/core";

/**
 * The layout another screen saved, as this screen takes it in.
 *
 * ⚠ A HOST THIS SCREEN HAS NOT HEARD OF IS NOT A HOST THAT IS GONE. The layout was read just
 * now; the host list this screen holds may be older: a host added on another device a moment
 * ago, a host read still on the wire or one that failed (the feed reports no error until its
 * first read ends). Hydrated against that list, the other device's pane was dropped from this
 * screen, and this screen's next edit saved the layout without it, so it was gone on every
 * device. So every slot is kept as stored, and the screen reads its hosts again when one is
 * missing. A host that really is gone leaves the layout on that read (`ShellState.adopt`): not
 * here, and not on load, which adopts the stored layout again once the event stream is ready.
 */
export function adoptedLayout(payload: unknown): TerminalLayout {
  return normalizeLayout(payload ?? defaultLayout(), [], { fleetKnown: false });
}

/** Whether `layout` has a pane on a host `hosts` lacks: the list is behind and should be read again. */
export function namesUnknownHost(layout: TerminalLayout, hosts: readonly GridHost[]): boolean {
  const known = new Set(hosts.map((host) => host.id));
  return layout.slots.some((slot) => slot !== null && !known.has(slot.hostId));
}

/**
 * A layout read that failed is made again, later each time (1 s, 2 s, 4 s … 30 s), so a screen that
 * lost the server for a moment does not keep the layout it had before the gap, and a server that is
 * down is not asked in a tight loop. One retry waits at a time; a read that succeeds by any path
 * cancels it and starts the next failure from the shortest delay.
 */
export class LayoutRetry {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;

  constructor(
    private readonly read: () => void,
    private readonly minMs = 1_000,
    private readonly maxMs = 30_000,
  ) {}

  failed(): void {
    if (this.timer) return;
    const delay = Math.min(this.maxMs, this.minMs * 2 ** this.attempt);
    this.attempt += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.read();
    }, delay);
  }

  succeeded(): void {
    this.attempt = 0;
    this.cancel();
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
