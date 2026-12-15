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
export function requireFileAccess(session: KeyBackedSession): void {
  const key = session.apiKey;
  if (key && key.tier === "read") {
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
