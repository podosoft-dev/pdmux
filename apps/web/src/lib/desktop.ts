import type { SyncConflict } from "@pdmux/desktop-protocol";

export interface DesktopStatusView {
  local: boolean;
  user?: { id: string; name: string; email: string; image?: string | null; role?: string | null } | null;
  connected?: boolean;
  /** Whether this app is signed in to a server, connected or not. Absent from an older API. */
  signedIn?: boolean;
  /** The server ended the sign-in by itself: its hosts are hidden until the person signs in again. */
  signInEnded?: boolean;
  bridgeConnected?: boolean;
  serverUrl?: string | null;
  scopeId?: string | null;
  organizations?: Array<{ id: string; name: string }>;
  lastSync?: string | null;
  /** The person may not add hosts to this workspace, so this computer is not in it. Absent from an older API. */
  notShared?: boolean;
  error?: string | null;
  conflicts?: SyncConflict[];
}

/**
 * Whether what the page loaded belongs to another connection than `next`: another server, person or workspace, or
 * the same server that was away and is back (the page may have opened without its pictures). An error that begins,
 * or changes, is no reason: there is nothing new to read from a server that is away.
 */
export function desktopDataStale(before: DesktopStatusView, next: DesktopStatusView): boolean {
  return next.signedIn !== before.signedIn || next.connected !== before.connected || next.user?.id !== before.user?.id || next.scopeId !== before.scopeId
    || next.serverUrl !== before.serverUrl || (Boolean(before.error) && !next.error);
}

export interface DesktopConnectionBridge {
  connect(url?: string): Promise<unknown>;
  authenticate(code: string): Promise<unknown>;
  workspace(id: string | null): Promise<unknown>;
  disconnect(): Promise<unknown>;
  open(page: "account" | "admin"): Promise<unknown>;
  onChanged?(listener: () => void): () => void;
}
export type DesktopAction = "backup" | "open-data" | "check-updates";
export interface LocalAgentStatus { phase: "starting" | "ready" | "failed" | "stopped"; hostId?: string; code?: string }
export function desktopLocalAgent(): { status(): Promise<LocalAgentStatus>; retry(): Promise<LocalAgentStatus> } | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { pdmuxDesktop?: { localAgent?: { status(): Promise<LocalAgentStatus>; retry(): Promise<LocalAgentStatus> } } }).pdmuxDesktop?.localAgent;
}
interface DesktopActions { run(action: DesktopAction): Promise<void>; onSettings?(listener: () => void): () => void }
export function desktopActions(): DesktopActions | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { pdmuxDesktop?: { actions?: DesktopActions } }).pdmuxDesktop?.actions;
}
/** Signed in to a server, which may be away. An older API says only whether it is connected. */
export function signedInToServer(status: DesktopStatusView): boolean {
  return status.signedIn ?? status.connected === true;
}

export function desktopConnection(): DesktopConnectionBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { pdmuxDesktop?: { connection?: DesktopConnectionBridge } }).pdmuxDesktop?.connection;
}

export function desktopPreferences(): { read(): Promise<unknown>; save(value: unknown): Promise<unknown> } | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { pdmuxDesktop?: { preferences?: { read(): Promise<unknown>; save(value: unknown): Promise<unknown> } } }).pdmuxDesktop?.preferences;
}

/** The server link's status line (apps/desktop/src/server-link.ts). Never carries its token. */
export type ServerLinkPhase = "off" | "signed-out" | "reachable" | "preparing" | "connected" | "installed" | "not-installed" | "blocked" | "error";
export interface ServerLinkStatus { enabled: boolean; phase: ServerLinkPhase; code?: string; serverNotTold?: boolean }
export interface DesktopServerLink { status(): Promise<ServerLinkStatus | undefined>; set(enabled: boolean): Promise<ServerLinkStatus | undefined> }
export function desktopServerLink(): DesktopServerLink | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { pdmuxDesktop?: { serverLink?: DesktopServerLink } }).pdmuxDesktop?.serverLink;
}
export function desktopPlatform(): string | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { pdmuxDesktop?: { platform?: string } }).pdmuxDesktop?.platform;
}
