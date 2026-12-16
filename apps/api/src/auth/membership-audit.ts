import type { AuditRecorderService } from "@podosoft/podokit-runtime";
import { clientAddressOf } from "../core/client-address";
import type { AuthSession } from "./auth.service";

export interface MembershipAuditEvent {
  action: string;
  /** The person whose membership changed. */
  userId: string;
  email: string | null;
  details: Record<string, unknown>;
}

export type MembershipAudit = (request: Request, session: AuthSession, event: MembershipAuditEvent) => Promise<void>;

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/**
 * Records membership changes the application's own routes make, in the shape the
 * audit-log module gives Better Auth's. `recorder` answers undefined when that
 * module is not installed, so `auth` does not depend on it.
 */
export function membershipAudit(recorder: () => AuditRecorderService | undefined): MembershipAudit {
  return async (request, session, { action, userId, email, details }) => {
    const key = session.apiKey;
    await recorder()?.record({
      action,
      actorId: session.user.id,
      actorName: text(session.user.name),
      actorEmail: text(session.user.email),
      targetType: "user",
      targetId: userId,
      targetLabel: email ?? userId,
      ip: clientAddressOf(request.headers) ?? null,
      metadata: { ...details, ...(key ? { apiKey: { id: key.keyId, name: key.name } } : {}) },
    });
  };
}
