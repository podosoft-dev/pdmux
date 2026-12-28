import { chatPlugin } from "../chat/chat.http";
import { conversationsPlugin } from "../conversations/conversations.http";
import { conversationActionsPlugin } from "../conversations/actions";
import { AGENT_WS_PATH, TERMINAL_WS_PATH } from "@pdmux/protocol";
import { Elysia } from "elysia";
import { MEMBERSHIPS } from "../auth/memberships";
import { ACCESS_POLICY, REQUEST_GUARDS, type PodokitModule } from "../core/services";
import { dropLostOrganization } from "../fleet/member-scope";
import { automationHttpPlugin } from "../automation/automation.http";
import { claimsHttpPlugin } from "../claims/claims.http";
import { identityIconsHttpPlugin } from "../identity-icons/identity-icons.http";
import { keyPermissionsPlugin } from "../key-permissions/key-permissions.http";
import { notesHttpPlugin } from "../notes/notes.http";
import { configureSecretRequests, secretRequestsPlugin } from "../secret-requests/secret-requests.http";
import { pdmuxHttpPlugin } from "./pdmux.http";
import { createPdmuxServices } from "./pdmux.services";
import { PdmuxGateway } from "./pdmux.gateway";
import { PDMUX_GATEWAY, pdmuxWsPlugin } from "./pdmux.ws";

export const pdmuxModule: PodokitModule = {
  name: "pdmux",
  configure: (env, services): void => {
    const pdmux = createPdmuxServices(services, env);
    configureSecretRequests(services, pdmux);
    const memberships = services.tryResolve(MEMBERSHIPS);
    const gateway = new PdmuxGateway(pdmux, memberships);
    const unsubscribe = memberships?.onChange((change) => gateway.membershipChanged(change));
    services.register(PDMUX_GATEWAY, gateway, () => { unsubscribe?.(); gateway.close(); });
    services.onStart(() => gateway.start());
    if (memberships) {
      // Every request's scope comes from its session, read once per request: an organization the
      // person was taken out of is taken out of it before any route reads it.
      services.resolve(REQUEST_GUARDS).register(async ({ request }) => {
        const session = await pdmux.auth.session(request).catch(() => null);
        await dropLostOrganization(session, async (userId, organizationId) => (await memberships.organizationRoles(userId, organizationId)) !== null);
      });
    }
    const access = services.resolve(ACCESS_POLICY);
    access.register("*", "/mcp", "public");
    access.register("POST", "/agent/enroll", "public");
    access.register("GET", "/agent-kit", "public");
    access.register("GET", "/agent-kit/manifest", "public");
    access.register("*", AGENT_WS_PATH, "public");
    access.register("*", TERMINAL_WS_PATH, "public");
  },
  plugin: (context) => new Elysia({ name: "pdmux" })
    .use(pdmuxHttpPlugin(context))
    .use(automationHttpPlugin(context))
    .use(claimsHttpPlugin(context))
    .use(identityIconsHttpPlugin(context))
    .use(notesHttpPlugin(context))
    .use(keyPermissionsPlugin(context))
    .use(secretRequestsPlugin(context))
    .use(conversationsPlugin(context))
    .use(chatPlugin(context))
    .use(conversationActionsPlugin(context))
    .use(pdmuxWsPlugin(context)),
};
