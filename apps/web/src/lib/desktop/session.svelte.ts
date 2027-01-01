/**
 * The desktop app's connection as the page knows it, read once for the whole shell: the account menu and the
 * "sign-in ended" notice draw the same status and run the same sign-in. The menu is not on every page (a
 * phone has it on home only), so neither the reading nor the sign-in window can be the menu's.
 */
import { getContext, setContext } from "svelte";
import { desktopConnection, desktopDataStale, signedInToServer, type DesktopConnectionBridge, type DesktopStatusView } from "#lib/desktop.js";

const POLL_MS = 3_000;

export interface DesktopSessionOptions {
  /** What the page loaded belongs to another connection: read it again. `signInChanged` when the app signed in or out. */
  reload: (signInChanged: boolean) => Promise<void>;
  /** A step the person asked for failed. */
  failed?: () => void;
  read?: () => Promise<Response>;
  bridge?: () => DesktopConnectionBridge | undefined;
}

export class DesktopSession {
  status = $state<DesktopStatusView>({ local: true });
  /** The sign-in window (`login-dialog.svelte`). */
  loginOpen = $state(false);
  busy = $state(false);
  failed = $state(false);
  code = $state("");
  private refreshing = false;

  constructor(initial: DesktopStatusView, private readonly options: DesktopSessionOptions) {
    this.status = initial;
  }

  private bridge(): DesktopConnectionBridge | undefined {
    return (this.options.bridge ?? desktopConnection)();
  }

  async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const response = await (this.options.read ?? (() => fetch("/api/desktop/status")))();
      if (!response.ok) return;
      const next = await response.json() as DesktopStatusView;
      const before = this.status;
      const changed = desktopDataStale(before, next);
      this.status = next;
      if (next.connected && next.user) { this.loginOpen = false; this.code = ""; }
      if (changed) await this.options.reload(next.signedIn !== before.signedIn);
    } catch { /* A local restart does not replace the last known account with an anonymous one. */ }
    finally { this.refreshing = false; }
  }

  /** Reads now, every few seconds and when the shell says the connection changed. Returns the way to stop. */
  start(): () => void {
    void this.refresh();
    const interval = setInterval(() => { void this.refresh(); }, POLL_MS);
    const unsubscribe = this.bridge()?.onChanged?.(() => { void this.refresh(); });
    return () => { clearInterval(interval); unsubscribe?.(); };
  }

  async run(action: () => Promise<unknown>): Promise<void> {
    this.busy = true;
    this.failed = false;
    try { await action(); await this.refresh(); }
    catch { this.failed = true; this.options.failed?.(); }
    finally { this.busy = false; }
  }

  async signIn(): Promise<void> {
    this.loginOpen = true;
    await this.run(async () => {
      const bridge = this.bridge();
      if (!bridge) throw new Error("Desktop login unavailable");
      await bridge.connect();
    });
  }

  async closeLogin(): Promise<void> {
    if (this.busy) return;
    this.loginOpen = false;
    this.code = "";
    // ⚠ Not for a sign-in that holds while its server is away: giving up the window would end it.
    if (!signedInToServer(this.status)) await this.run(async () => { await this.bridge()?.disconnect(); });
  }
}

const KEY = Symbol("pdmux.desktop-session");

export function provideDesktopSession(session: DesktopSession): DesktopSession {
  setContext(KEY, session);
  return session;
}

/** Undefined where no shell provides one (a component on its own in a test). */
export function useDesktopSession(): DesktopSession | undefined {
  return getContext<DesktopSession | undefined>(KEY);
}
