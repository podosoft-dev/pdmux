/**
 * `GET /install.sh` — the public one-line installer.
 *
 *   curl -fsSL https://pdmux.example.com/install.sh | sh -s -- --code pdmxe_…
 *
 * Public by necessity: the machine being onboarded has no session, no credential
 * and nothing installed. It is listed in `APP_PUBLIC_PATHS` (public-paths.ts) so a backend
 * outage cannot turn it into a 503, and in the noindex list (search-indexing.ts)
 * because a shell script has no business in a search result.
 *
 * What it answers, and what makes that safe, is in lib/server/install-script/respond.ts.
 */

import type { RequestHandler } from "@sveltejs/kit";
import { renderInstallScript, renderUnavailableScript } from "#lib/server/install-script/render.js";
import { installScriptResponse } from "#lib/server/install-script/respond.js";

/** The body depends on request headers, so it can never be baked at build time. */
export const prerender = false;

export const GET: RequestHandler = (event) =>
  installScriptResponse(event.request, {
    contentType: "text/x-shellscript; charset=utf-8",
    render: renderInstallScript,
    unavailable: renderUnavailableScript,
  });
