import { Elysia } from "elysia";
import { AppException } from "../common/app-exception";
import type { KeyInvitationsService } from "./key-invitations.service";
import type { KeyCaller } from "./key-teams.service";

/**
 * `POST /people/invitations` `{ email, confirm }`, for a personal API key with the extra permission `organizations:invite`.
 * ⚠ KEYS ONLY, as the other `/people` addresses (`key-teams.http.ts`, which mounts this one).
 *
 * Without `confirm: true` it answers 400 `INVITE_CONFIRMATION_REQUIRED` with what it would open in `details.plan`.
 */
export function invitationRoute(invitations: KeyInvitationsService | null, callerOf: (request: Request) => Promise<KeyCaller>) {
  return new Elysia({ name: "pdmux.key-invitations" })
    .post("/people/invitations", async ({ request, body, set }) => {
      const caller = await callerOf(request);
      // As the switch answers when it is off: the desktop app has no organizations.
      if (!invitations) throw new AppException("ORGANIZATIONS_DISABLED", "This feature is disabled.", 404);
      if (typeof body !== "object" || body === null || !("confirm" in body) || body.confirm !== true) {
        const { plan } = await invitations.plan(caller, body);
        throw new AppException("INVITE_CONFIRMATION_REQUIRED", `Nothing was done. ${plan.says} Send confirm: true once the person agreed to this.`, 400, { plan });
      }
      const { invitation, mail } = await invitations.invite(caller, body);
      set.status = 201;
      return { invitation, mail };
    });
}
