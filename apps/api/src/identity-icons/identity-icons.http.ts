import { Elysia } from "elysia";

import { dto } from "../common/dto";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import type { AppPlugin } from "../core/services";
import { audit, sessionFor } from "../pdmux/pdmux.http";
import { PDMUX } from "../pdmux/pdmux.services";
import { PutIdentityIconDto } from "./dto/identity-icon.dto";
import { IdentityIcon } from "./identity-icon.entity";
import { IdentityIconsService } from "./identity-icons.service";

export const IDENTITY_ICON_HTTP_ROUTES = [
  "GET /identity-icons",
  "GET /identity-icons/:key/:theme/:imageId",
  "PUT /identity-icons/:key/:theme",
  "DELETE /identity-icons/:key/:theme",
] as const;

/** A server setting: which icon and theme changed, never the picture. */
const target = (key: string, theme: string): { type: string; id: string; label: string; metadata: Record<string, string> } =>
  ({ type: "app-settings", id: "identity-icons", label: key, metadata: { key, theme } });

/**
 * The pictures that replace the product's icons on this server (docs/IDENTITY-ICONS.md). Anybody signed in reads
 * them; only a server administrator changes them.
 */
export const identityIconsHttpPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);
  const icons = new IdentityIconsService(pdmux.dataSource.getRepository(IdentityIcon));

  return new Elysia({ name: "pdmux.identity-icons.http" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .get("/identity-icons", async ({ request }) => {
      await sessionFor(pdmux, request);
      return { icons: await icons.list() };
    })
    .get("/identity-icons/:key/:theme/:imageId", async ({ request, params }) => {
      await sessionFor(pdmux, request);
      const image = await icons.picture(params.key, params.theme, params.imageId);
      return new Response(new Uint8Array(image), { headers: {
        "content-type": "image/png",
        // The address holds the picture's id: a new picture has a new one.
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      } });
    })
    .put("/identity-icons/:key/:theme", async ({ request, params, body }) => {
      const session = await pdmux.auth.requireAdmin(request);
      const { image } = dto(PutIdentityIconDto, body);
      return audit(pdmux, request, session, "identity-icon.set",
        () => icons.put(params.key, params.theme, image),
        (saved) => target(saved.key, saved.theme));
    })
    .delete("/identity-icons/:key/:theme", async ({ request, params }) => {
      const session = await pdmux.auth.requireAdmin(request);
      const removed = await icons.remove(params.key, params.theme);
      if (removed) await pdmux.audit.recordRequest("identity-icon.remove", request, session, target(params.key, params.theme));
      return { removed };
    });
};
