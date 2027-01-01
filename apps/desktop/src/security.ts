export function normalizeFingerprint(value: string): string {
  const fingerprint = value.trim();
  // Electron exposes Chromium's sha256/base64 form; configuration uses hex.
  if (fingerprint.startsWith("sha256/")) {
    const encoded = fingerprint.slice(7);
    if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) return "";
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length !== 32 || bytes.toString("base64") !== encoded) return "";
    return bytes.toString("hex").toUpperCase();
  }
  const hex = fingerprint.replaceAll(":", "").toUpperCase();
  return /^[A-F0-9]{64}$/.test(hex) ? hex : "";
}

export function isAllowedAppNavigation(target: string, appUrl: string): boolean {
  try {
    return new URL(target).origin === new URL(appUrl).origin;
  } catch {
    return false;
  }
}

/** Installed fonts are available only to the local app's own main frame. */
export function isAllowedFontPermission(permission: string, local: boolean, ownWindow: boolean, mainFrame: boolean, requestingUrl: string | undefined, appUrl: string): boolean {
  return permission === "local-fonts" && local && ownWindow && mainFrame &&
    requestingUrl !== undefined && isAllowedAppNavigation(requestingUrl, appUrl);
}

/**
 * Writing the clipboard is available to the app's own main frame, whether its server is local or
 * remote: a program in a terminal copies after a round trip to the host, where the older
 * selection-based copy may be refused. Reading the clipboard is a different permission and stays refused.
 */
export function isAllowedClipboardWrite(permission: string, ownWindow: boolean, mainFrame: boolean, requestingUrl: string | undefined, appUrl: string): boolean {
  return permission === "clipboard-sanitized-write" && ownWindow && mainFrame &&
    requestingUrl !== undefined && isAllowedAppNavigation(requestingUrl, appUrl);
}

export function isAllowedExternalUrl(target: string, appUrl: string): boolean {
  try {
    const url = new URL(target);
    return url.protocol === "https:" && url.origin !== new URL(appUrl).origin;
  } catch {
    return false;
  }
}

/** The part of Electron's `WebContents` the guards below use. */
export interface GuardedContents {
  setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
  on(event: "will-navigate", listener: (event: { preventDefault(): void }, url: string) => void): unknown;
}

/**
 * Keeps the window on the app's own address and hands HTTPS links to the browser.
 *
 * ⚠ `appUrl` IS ASKED EACH TIME. A local runtime that was started again has another address; guards made
 * with the first one refused every navigation inside the app from then on.
 */
export function guardNavigation(contents: GuardedContents, appUrl: () => string, openExternal: (url: string) => void): void {
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url, appUrl())) openExternal(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (isAllowedAppNavigation(url, appUrl())) return;
    event.preventDefault();
    if (isAllowedExternalUrl(url, appUrl())) openExternal(url);
  });
}

/** Whether the app's own window may use a permission, at the address the app has when it asks. */
export function appPermission(own: unknown, local: () => boolean, appUrl: () => string) {
  return (contents: unknown, permission: string, details: { isMainFrame: boolean; requestingUrl?: string }): boolean =>
    isAllowedFontPermission(permission, local(), contents === own, details.isMainFrame, details.requestingUrl, appUrl()) ||
    isAllowedClipboardWrite(permission, contents === own, details.isMainFrame, details.requestingUrl, appUrl());
}

export function certificateMatches(
  requestHost: string,
  certificateFingerprint: string,
  remoteUrl: string,
  pins: readonly string[],
): boolean {
  try {
    const expectedHost = new URL(remoteUrl).hostname;
    if (requestHost !== expectedHost) return false;
    const actual = normalizeFingerprint(certificateFingerprint);
    return actual !== "" && pins.some((pin) => normalizeFingerprint(pin) === actual);
  } catch {
    return false;
  }
}
