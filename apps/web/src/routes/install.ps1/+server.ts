/**
 * `GET /install.ps1` — the installer for a Windows host.
 *
 *   $env:PDMUX_CODE = 'pdmxe_…'; irm https://pdmux.example.com/install.ps1 | iex
 *
 * Public for the same reason as `/install.sh`, and answered the same way: see
 * lib/server/install-script/respond.ts.
 */

import type { RequestHandler } from "@sveltejs/kit";
import { renderUnavailableWindowsScript, renderWindowsInstallScript } from "#lib/server/install-script/render.js";
import { installScriptResponse } from "#lib/server/install-script/respond.js";

/** The body depends on request headers, so it can never be baked at build time. */
export const prerender = false;

export const GET: RequestHandler = (event) =>
  installScriptResponse(event.request, {
    // `irm` hands text to `iex` only when the type is text.
    contentType: "text/plain; charset=utf-8",
    render: renderWindowsInstallScript,
    unavailable: renderUnavailableWindowsScript,
  });
