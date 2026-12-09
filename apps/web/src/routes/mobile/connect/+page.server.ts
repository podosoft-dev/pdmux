import { error, redirect } from "@sveltejs/kit";
import { requireBackendAvailable } from "#lib/server/guards.js";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ locals, url, setHeaders }) => {
  requireBackendAvailable(locals);
  const clientID = url.searchParams.get("client_id");
  const state = url.searchParams.get("state");
  const challenge = url.searchParams.get("code_challenge");
  const base64URL = /^[A-Za-z0-9_-]{43}$/;
  if (clientID !== "pdmux-ios" || !state || !base64URL.test(state) || !challenge || !base64URL.test(challenge)) {
    error(400);
  }
  setHeaders({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  if (!locals.user) redirect(303, `/login?redirect=${encodeURIComponent(url.pathname + url.search)}`);
  return { clientID, state, challenge, userName: locals.user.name };
};
