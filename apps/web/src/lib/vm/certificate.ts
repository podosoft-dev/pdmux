/**
 * The SHA-256 fingerprint of one PEM certificate, as the server shows it (`AA:BB:…`). Null when the text is
 * not exactly one certificate, or on a page without HTTPS, where the browser has no digest.
 */
export async function certificateFingerprint(pem: string): Promise<string | null> {
  const body = /^-----BEGIN CERTIFICATE-----([^]+)-----END CERTIFICATE-----$/.exec(pem.trim())?.[1];
  if (!body || !globalThis.crypto?.subtle) return null;
  try {
    const der = Uint8Array.from(atob(body.replace(/\s+/g, "")), (char) => char.charCodeAt(0));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", der));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(":");
  } catch {
    return null;
  }
}
