import { redirect } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";
import { requireBackendAvailable } from "#lib/server/guards.js";
import type { InputGates } from "#lib/dashboard/session-automation.js";
import type { FleetScopeView, FleetSettingsView, HostView, LayoutSet, PrefsView } from "#lib/dashboard/types.js";
import type { SharedSession } from "@pdmux/protocol/shares";
import { normalizeTerminalPresentation } from "@pdmux/core";
import { isTeamEntry, sharingOf } from "#lib/team-shares/list-origin.js";

/**
 * A pane in its own window.
 *
 * The target travels in the query string rather than in a store: a detached window
 * is opened with `window.open`, survives a reload, and can be bookmarked — none of
 * which works if the only copy of "which session am I" lives in the opener's memory.
 */
export const load: PageServerLoad = async ({ locals, url, fetch }) => {
  requireBackendAvailable(locals);
  if (!locals.user) redirect(303, `/login?redirect=${encodeURIComponent(`${url.pathname}${url.search}`)}`);

  const hostId = url.searchParams.get("host") ?? "";
  const kindParam = url.searchParams.get("kind");
  const kind = kindParam === "shell" || kindParam === "new" ? kindParam : "attach";
  const session = url.searchParams.get("session");
  const backend = url.searchParams.get("backend") === "native" ? "native" as const : undefined;
  const tmuxCandidate = url.searchParams.get("tmuxId");
  const tmuxId = tmuxCandidate && /^\$[0-9]{1,16}$/.test(tmuxCandidate) ? tmuxCandidate : undefined;
  const candidate = url.searchParams.get("sessionId");
  const sessionId = candidate && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate) ? candidate : undefined;
  let tags: unknown;
  try { tags = JSON.parse((url.searchParams.get("tags") ?? "").slice(0, 4096)); } catch { /* Invalid display metadata never prevents attaching. */ }
  const presentation = normalizeTerminalPresentation({ label: url.searchParams.get("label"), tags });

  let hostLabel = hostId;
  let host: HostView | null = null;
  // Fail closed, as the shell does: a window that could not ask draws no administrator's changes.
  let canManage = false;
  // How this person reaches the host, as the dashboard reads it: the host list's `sharing` (a whole host a team
  // shares), and the sessions a team shares on their own. `GET /hosts/:id` carries neither. Without them a view
  // pane here did not know it was one: no read-only line, and it offered "fit to this screen" (`paneViewOnly`).
  const [hostAnswer, scopeAnswer, listAnswer, sharedAnswer, flagsAnswer, fleetAnswer, prefsAnswer] = await Promise.allSettled([
    fetch(`/api/hosts/${hostId}`), fetch("/api/fleet/scope"), fetch("/api/hosts"), fetch("/api/shares/sessions"),
    fetch("/api/account/capabilities"), fetch("/api/fleet/settings"), fetch("/api/prefs"),
  ]);
  try {
    if (hostAnswer.status === "fulfilled" && hostAnswer.value.ok) {
      host = (await hostAnswer.value.json()) as HostView;
      hostLabel = host.label;
    }
  } catch {
    // A missing label costs the window's title, not the terminal.
  }
  try {
    if (scopeAnswer.status === "fulfilled" && scopeAnswer.value.ok) canManage = ((await scopeAnswer.value.json()) as FleetScopeView).canManage === true;
  } catch {
    // Without an answer the window offers what any member may do.
  }

  // Unanswered (team sharing off, an older API): nothing is read only, as before. The server refuses a viewer's input either way.
  let listed: { sharing?: unknown } | null = null;
  let sharedSessions: SharedSession[] = [];
  try {
    if (listAnswer.status === "fulfilled" && listAnswer.value.ok) {
      const hosts = (await listAnswer.value.json()) as unknown;
      const entry = Array.isArray(hosts) ? (hosts as Array<{ id?: unknown; sharing?: unknown }>).find((one) => one.id === hostId) : undefined;
      if (entry) listed = { sharing: entry.sharing };
    }
  } catch {
    // An unreadable list keeps the pane as it was before.
  }
  try {
    if (sharedAnswer.status === "fulfilled" && sharedAnswer.value.ok) {
      const body = (await sharedAnswer.value.json()) as { sessions?: unknown };
      if (Array.isArray(body.sessions)) sharedSessions = (body.sessions as SharedSession[]).filter((one) => one.hostId === hostId);
    }
  } catch {
    // As above.
  }

  // Whether anything may go into the session at all. Not answered, nothing is said of it.
  const gates: InputGates = {};
  try {
    if (flagsAnswer.status === "fulfilled" && flagsAnswer.value.ok) gates.enabled = ((await flagsAnswer.value.json()) as { appFlags?: Record<string, boolean> }).appFlags?.automationEnabled;
    // A host a team shares is under its own organization's pause, not under the one read here, and `host` does not say that it is one.
    if (listed && !isTeamEntry(sharingOf(listed)) && fleetAnswer.status === "fulfilled" && fleetAnswer.value.ok) gates.paused = ((await fleetAnswer.value.json()) as FleetSettingsView).automationPaused;
  } catch {
    // As above.
  }

  // Whose chat the window opens with: the desktop app names the person by their set of layouts, a server names none
  // (undefined). Null while that is not known; the window then asks as soon as its event stream is open.
  let layoutSet: LayoutSet | null | undefined = null;
  try {
    if (prefsAnswer.status === "fulfilled" && prefsAnswer.value.ok) layoutSet = ((await prefsAnswer.value.json()) as PrefsView).layoutSet;
  } catch {
    // As above.
  }

  return { hostId, kind, session, hostLabel, host, backend, sessionId, tmuxId, canManage, presentation, listed, sharedSessions, gates, layoutSet };
};
