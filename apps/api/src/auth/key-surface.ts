import { AppException } from "@podosoft/podokit-contracts";

/** The part of a session that says an API key stands behind it. */
export interface KeyBackedSession {
  apiKey?: { keyId: string; tier: "read" | "write" | "admin" } | null;
}

export const API_KEY_SURFACE_REFUSED = "API_KEY_FORBIDDEN" as const;

/**
 * A key below the write tier may not read a host's files. The REST rule refuses by
 * method only, and a read of a host's home folder is not harmless.
 */
/**
 * Whether the caller may read what a host holds (files, Git content): everyone but a read key. The one rule
 * behind `requireFileAccess` and behind the parts of an answer that are left out for a read key instead of
 * refusing the whole answer (the seen overlaps' address and files, docs/CLAIMS.md §9).
 */
export function readsHostContent(session: KeyBackedSession): boolean {
  return session.apiKey?.tier !== "read";
}

export function requireFileAccess(session: KeyBackedSession): void {
  if (!readsHostContent(session)) {
    throw new AppException(API_KEY_SURFACE_REFUSED, "Reading host files needs an API key with the write tier.", 403, {
      reason: "tier",
    });
  }
}

/** The desktop bridge is never for a key, whatever its tier. */
export function refuseKeyOnBridge(session: KeyBackedSession): void {
  if (session.apiKey) {
    throw new AppException(API_KEY_SURFACE_REFUSED, "API keys cannot open the desktop bridge.", 403, { reason: "surface" });
  }
}
