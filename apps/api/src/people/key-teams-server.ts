import type { User } from "better-auth";
import { isAPIError } from "better-auth/api";

import { betterAuthApiKeys } from "../auth/api-keys";
import { featureFlags } from "../auth/auth-config-store";
import { getAuth } from "../auth/auth-provider";
import { readFeatureFlags } from "../auth/feature-gate";
import { actAsPerson, type ActingPerson } from "../auth/key-acting";
import { membershipChanges } from "../auth/memberships";
import { betterAuthTeamStore, TeamService } from "../auth/org-teams";
import { AppException } from "../common/app-exception";
import { recordAudit } from "../common/audit-text";
import { DATABASE, type ServiceRegistry } from "../core/services";
import { KeyedMutex } from "../desktop/keyed-mutex";
import { teamSharingEnabled } from "../fleet/team-sharing-enabled";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { KeyTeamsService } from "./key-teams.service";

export { keyInvitations } from "./key-invitations-server";

/**
 * `KeyTeamsService` with Better Auth and the database of this server.
 *
 * ⚠ SERVER ONLY. The desktop build swaps this file for `desktop/profile/excluded-modules.ts`
 * (tools/desktop-build-profile.mjs): it has no organizations, and this would bring Better Auth's organization plugin into
 * the app. So the routes and the tools import only types from the service.
 */

type CreateTeam = (input: { body: { name: string; organizationId: string }; headers: Headers }) => Promise<{ id: string; name: string }>;

/** Better Auth's refusal with its own code, as the rest of the API answers. */
function asAppException(error: unknown): unknown {
  if (!isAPIError(error)) return error;
  const { code, message } = (error.body ?? {}) as { code?: unknown; message?: unknown };
  return new AppException(
    typeof code === "string" ? code : "TEAM_NOT_CREATED",
    typeof message === "string" ? message : "The team was not created",
    typeof error.statusCode === "number" && error.statusCode >= 400 ? error.statusCode : 500,
  );
}

async function createTeam(person: ActingPerson, body: { name: string; organizationId: string }): Promise<{ id: string; name: string }> {
  // The organization plugin's functions are not in the type of the instance the desktop build shares.
  const { createTeam: call } = getAuth().api as unknown as { createTeam: CreateTeam };
  try {
    const { id, name } = await actAsPerson("/organization/create-team", person, (headers) => call({ body, headers }));
    return { id, name };
  } catch (error) {
    throw asAppException(error);
  }
}

export function keyTeams(services: ServiceRegistry, pdmux: Pick<PdmuxServices, "dataSource" | "keyPermissions">): KeyTeamsService | null {
  const database = services.tryResolve(DATABASE);
  // Absent only in a test that builds the routes alone.
  if (!database) return null;
  const { sql } = database;
  const turns = new KeyedMutex();
  return new KeyTeamsService({
    sql,
    teams: new TeamService({ sql, store: () => betterAuthTeamStore(getAuth()), changed: membershipChanges.publish }),
    flags: () => readFeatureFlags(featureFlags),
    sharingOn: teamSharingEnabled,
    permissions: () => pdmux.keyPermissions,
    keys: { keysOn: async () => (await readFeatureFlags(featureFlags)).apiKey, find: (keyId) => betterAuthApiKeys().find(keyId) },
    userOf: async (userId) => (await (await getAuth().$context).internalAdapter.findUserById(userId)) as User | null,
    createTeam,
    // ⚠ ONE AT A TIME, NOT ONE PER ORGANIZATION, for the reason `ExposureNames.hold` gives: the lock keeps a connection.
    exclusively: (organizationId, work) => turns.run(["team"], async () => {
      if (pdmux.dataSource.options.type !== "postgres") return work();
      return pdmux.dataSource.transaction(async (manager) => {
        await manager.query("SET LOCAL idle_in_transaction_session_timeout = 0");
        await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`key-team:${organizationId}`]);
        return work();
      });
    }),
    audit: recordAudit,
  });
}
