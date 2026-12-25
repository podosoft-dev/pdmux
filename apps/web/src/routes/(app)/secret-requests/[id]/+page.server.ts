import { redirect } from "@sveltejs/kit";
import { readSecretRequest } from "#lib/secret-requests/request.js";
import { requireBackendAvailable } from "#lib/server/guards.js";
import type { PageServerLoad } from "./$types";

/** In `(app)`, which the desktop build leaves out: the desktop app has no secret requests. */
export const load: PageServerLoad = async ({ locals, url, params, fetch, setHeaders }) => {
  requireBackendAvailable(locals);
  setHeaders({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  const signIn = `/login?redirect=${encodeURIComponent(url.pathname)}`;
  if (!locals.user) redirect(303, signIn);
  const outcome = await readSecretRequest(fetch, params.id);
  if (outcome.kind === "signed-out") redirect(303, signIn);
  return { requestId: params.id, outcome };
};
