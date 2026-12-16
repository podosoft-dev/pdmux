import { AGENT_WS_PATH, TERMINAL_WS_PATH } from "@pdmux/protocol";
import { Elysia } from "elysia";
import { MEMBERSHIPS } from "../auth/memberships";
import { ACCESS_POLICY, type PodokitModule } from "../core/services";
import { automationHttpPlugin } from "../automation/automation.http";
import { claimsHttpPlugin } from "../claims/claims.http";
import { notesHttpPlugin } from "../notes/notes.http";
import { pdmuxHttpPlugin } from "./pdmux.http";
import { createPdmuxServices } from "./pdmux.services";
import { PdmuxGateway } from "./pdmux.gateway";
import { PDMUX_GATEWAY, pdmuxWsPlugin } from "./pdmux.ws";

export const pdmuxModule: PodokitModule = {
  name: "pdmux",
  configure: (env, services): void => {
    const pdmux = createPdmuxServices(services, env);
    const memberships = services.tryResolve(MEMBERSHIPS);
    const gateway = new PdmuxGateway(pdmux, memberships);
    const unsubscribe = memberships?.onChange((change) => gateway.membershipChanged(change));
    services.register(PDMUX_GATEWAY, gateway, () => { unsubscribe?.(); gateway.close(); });
    services.onStart(() => gateway.start());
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
    .use(notesHttpPlugin(context))
    .use(pdmuxWsPlugin(context)),
};
