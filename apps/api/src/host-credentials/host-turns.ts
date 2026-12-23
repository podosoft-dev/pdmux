/** One sign-in or sign-out at a time on a host: the CLIs keep one file for whoever comes last. In memory, as connections are. */
export class HostTurns {
  private readonly held = new Set<string>();
  private readonly listeners: ((hostId: string) => void)[] = [];

  /** What gives the turn back, or null while somebody has it. */
  take(hostId: string): (() => void) | null {
    if (this.held.has(hostId)) return null;
    this.held.add(hostId);
    return () => {
      if (!this.held.delete(hostId)) return;
      for (const listener of this.listeners) listener(hostId);
    };
  }

  /** Told each time a host's turn is free again. */
  onFree(listener: (hostId: string) => void): void {
    this.listeners.push(listener);
  }
}
