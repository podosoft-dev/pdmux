import { randomBytes } from "node:crypto";
import type { User } from "better-auth";
import { isAPIError } from "better-auth/api";

import { recordUsable, tierOf } from "../auth/api-key-policy";
import { betterAuthApiKeys } from "../auth/api-keys";
import { featureFlags } from "../auth/auth-config-store";
import { getAuth } from "../auth/auth-provider";
import { readFeatureFlags } from "../auth/feature-gate";
import { actAsPerson, type ActingInvitation, type ActingPerson } from "../auth/key-acting";
import { setInvitationRules } from "../auth/key-invitations";
import { AppException } from "../common/app-exception";
import { recordAudit } from "../common/audit-text";
import { DATABASE, type ServiceRegistry } from "../core/services";
import { KeyedMutex } from "../desktop/keyed-mutex";
import { SentInvitations } from "../key-permissions/sent-invitations";
import { settingsTransport } from "../mail/plain-names";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { KeyInvitationsService, type NewInvitation } from "./key-invitations.service";

/**
 * `KeyInvitationsService` with Better Auth, the mailer and the database of this server.
 *
 * ⚠ SERVER ONLY, and reached through `key-teams-server.ts`, which the desktop build swaps.
 */

interface InviteCall {
  createInvitation: (input: { body: { email: string; role: "member"; organizationId: string }; headers: Headers }) => Promise<{ expiresAt: Date | string }>;
}

async function createInvitation(person: ActingPerson, { id, email, organizationId }: NewInvitation): Promise<{ storedId: string; expiresAt: Date; mail: Promise<boolean> }> {
  // The organization plugin's functions are not in the type of the instance the desktop build shares.
  const { createInvitation: call } = getAuth().api as unknown as InviteCall;
  const invitation: ActingInvitation = { id, email, organizationId };
  try {
    const { expiresAt } = await actAsPerson("/organization/invite-member", person, (headers) => call({ body: { email, role: "member", organizationId }, headers }), invitation);
    return { storedId: invitation.stored ?? "", expiresAt: new Date(expiresAt), mail: invitation.mail ?? Promise.resolve(false) };
  } catch (error) {
    // Better Auth's refusals keep their code. Anything else is the service's to make plain.
    const { code, message } = (isAPIError(error) ? (error.body ?? {}) : {}) as { code?: unknown; message?: unknown };
    if (isAPIError(error) && error.statusCode < 500 && typeof code === "string" && typeof message === "string") throw new AppException(code, message, error.statusCode);
    throw error;
  }
}

/** False when a mail would only be written down and never leave: nodemailer's transport for a server without SMTP. */
async function mailSet(): Promise<boolean> {
  const { transporter } = (await settingsTransport()) as { transporter?: { name?: string } };
  return transporter?.name !== "JSONTransport";
}

export function keyInvitations(services: ServiceRegistry, pdmux: Pick<PdmuxServices, "dataSource" | "keyPermissions">): KeyInvitationsService | null {
  const database = services.tryResolve(DATABASE);
  // Absent only in a test that builds the routes alone.
  if (!database) return null;
  const keys = betterAuthApiKeys();
  const turns = new KeyedMutex();
  const invitations = new KeyInvitationsService({
    sql: database.sql,
    flags: () => readFeatureFlags(featureFlags),
    permissions: () => pdmux.keyPermissions,
    sent: new SentInvitations(pdmux.dataSource),
    keys: { keysOn: async () => (await readFeatureFlags(featureFlags)).apiKey, find: (keyId) => keys.find(keyId) },
    keyOf: async (keyId) => {
      const record = await keys.find(keyId);
      return record && recordUsable(record, new Date()) ? { keyId: record.id, name: record.name ?? null, userId: record.referenceId, tier: tierOf(record.permissions) } : null;
    },
    userOf: async (userId) => (await (await getAuth().$context).internalAdapter.findUserById(userId)) as User | null,
    mailSet,
    // Letters and digits only: a mail program that makes links of text leaves out a sign at the end.
    newId: () => randomBytes(20).toString("hex"),
    createInvitation,
    // ⚠ ONE AT A TIME, NOT ONE PER ORGANIZATION, for the reason `ExposureNames.hold` gives: the lock keeps a connection.
    exclusively: (organizationId, work) => turns.run(["invitation"], async () => {
      if (pdmux.dataSource.options.type !== "postgres") return work();
      return pdmux.dataSource.transaction(async (manager) => {
        await manager.query("SET LOCAL idle_in_transaction_session_timeout = 0");
        await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`key-invitation:${organizationId}`]);
        return work();
      });
    }),
    audit: recordAudit,
  });
  setInvitationRules(invitations);
  pdmux.keyPermissions.onTakenBack(({ keyId, permission }) => { if (permission === "organizations:invite") void invitations.takenBack(keyId); });
  return invitations;
}
