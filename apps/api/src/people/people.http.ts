import { Elysia } from "elysia";

import { getAuth } from "../auth/auth-provider";
import { AppException } from "../common/app-exception";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import { clientAddressOf } from "../core/client-address";
import type { AppPlugin } from "../core/services";
import { isDesktopRuntime } from "../desktop/local-auth";
import { PDMUX } from "../pdmux/pdmux.services";
import { PeopleService, type UserStore } from "./people.service";

/**
 * What an API key with an extra permission does about people (`PeopleService`). A person does the same in the web app.
 *
 * - `POST /people/approvals` `{ userId, confirm? }`: `users:approve`
 */
export const peopleHttpPlugin: AppPlugin = (context) => {
  const services = context.services.resolve(PDMUX);
  // The desktop app has one person and no sign-ups.
  const people = isDesktopRuntime()
    ? null
    : new PeopleService({
        users: async () => (await getAuth().$context).adapter as unknown as UserStore,
        permissions: () => services.keyPermissions,
      });
  // Absent only in a test that builds these routes without the rest of the server.
  services.mcp?.setPeople(people);
  return new Elysia({ name: "pdmux.people" })
    .onBeforeHandle(() => services.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .post("/people/approvals", async ({ request, body }) => {
      const session = await services.auth.requireSession(request);
      if (!people) throw new AppException("PEOPLE_UNAVAILABLE", "The desktop app has no sign-ups to approve", 404);
      return people.approveSignUp(session, clientAddressOf(request.headers) ?? null, body);
    });
};
