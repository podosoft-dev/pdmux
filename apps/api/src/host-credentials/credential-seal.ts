import { decryptSecret, encryptSecret } from "@podosoft/podokit-auth";

/** The row a value is sealed for. */
export interface SealedFor {
  id: string;
  organizationId: string;
}

/** The value encrypted together with the row it belongs to. */
export function sealCredential({ id, organizationId }: SealedFor, value: string): string {
  return encryptSecret(JSON.stringify({ id, organizationId, value }));
}

/**
 * The value, or null when it cannot be read: another encryption key, a damaged text, or a ciphertext that was
 * sealed for another row. ⚠ THE REASON IS NOT KEPT: a parse error quotes what it could not parse.
 */
export function openCredential(row: SealedFor & { secret: string }): string | null {
  try {
    const sealed: unknown = JSON.parse(decryptSecret(row.secret));
    if (typeof sealed !== "object" || sealed === null) return null;
    const { id, organizationId, value } = sealed as Record<string, unknown>;
    return id === row.id && organizationId === row.organizationId && typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}
