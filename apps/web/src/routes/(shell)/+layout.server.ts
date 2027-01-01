import type { DesktopStatusView } from "#lib/desktop.js";
import { redirect } from "@sveltejs/kit";
import type { LayoutServerLoad } from "./$types";
import { requireBackendAvailable } from "#lib/server/guards.js";
import { looksLikePhone, stackedShellHint } from "#lib/server/phone-hint.js";
import { SHELL_COOKIE } from "#lib/dashboard/shell-cookie.js";
import { hostsAddress } from "#lib/settings/settings-state.svelte.js";
import { FLEET_SETTING_FALLBACK } from "#lib/dashboard/fleet-settings.js";
import { hostsFrom, type HostsFrom } from "#lib/dashboard/listed-hosts.js";
import { activeLayoutCookie } from "#lib/dashboard/layout-store.js";
import type { FleetScopeView, FleetSettingsView, HostView, PrefsView } from "#lib/dashboard/types.js";
import type { SharedSession } from "@pdmux/protocol/shares";
import { identityIconSource, type IdentityIconRef } from "#lib/dashboard/identity-pictures.js";

/**
 * What the product's shell needs, loaded once for every page inside it.
 *
 * The dashboard (`/`) and host management (`/hosts`) share a sidebar, so they share a
 * loader: the fleet, this user's stored screen and the collector's cadence are shell
 * data, not page data. Reading them per page would fetch the same three documents
 * twice and let the two screens disagree about the fleet.
 *
 * The guard order matters: `requireBackendAvailable` first, because a backend we cannot
 * reach must answer 503 rather than "log in" — bouncing a signed-in user to the login
 * page during an outage is how sessions get thrown away for no reason.
 */
const EMPTY_PREFS: PrefsView = { layouts: [], hostPrefs: {} };
/**
 * The whole settings document, not the four fields the cards read.
 *
 * `/settings` renders every one of them, so a fallback that carried a subset would
 * leave the screen typed for values it could not have. It is the mirror of the API's
 * own defaults and lives beside the bounds it belongs with (`fleet-settings.ts`).
 */
const FLEET_FALLBACK: FleetSettingsView = FLEET_SETTING_FALLBACK;

/**
 * Fail closed. If we could not ask whether this session may change the fleet, draw
 * no controls — an affordance that leads to a 403 is worse than no affordance
 * (`HostSidebar` states the same rule for its add tile).
 */
const SCOPE_FALLBACK: FleetScopeView = { personal: false, canManage: false };

/** First paint should not wait on a slow collector: a failed read falls back. */
async function readJson<T>(fetcher: typeof fetch, path: string, fallback: T): Promise<{ value: T; ok: boolean; from: HostsFrom | null }> {
  try {
    const response = await fetcher(path);
    if (!response.ok) return { value: fallback, ok: false, from: null };
    return { value: (await response.json()) as T, ok: true, from: hostsFrom(response.headers) };
  } catch {
    return { value: fallback, ok: false, from: null };
  }
}


export const load: LayoutServerLoad = async ({ locals, url, fetch, request, cookies }) => {
  requireBackendAvailable(locals);
  if (!locals.user) redirect(303, `/login?redirect=${encodeURIComponent(url.pathname)}`);
  // Hosts were a settings tab; an old link to the tab goes to the hosts page (contract §7).
  const hostsPage = hostsAddress(url);
  if (hostsPage) redirect(303, hostsPage);

  // This product shell owns `/account`, so it does not pass through PodoKit's
  // `(app)` layout where the enrolment redirect normally lives. Keep the API guard
  // authoritative and provide the same UX here before protected shell calls are made.
  const user = locals.user as App.Locals["user"] & { twoFactorEnabled?: boolean };
  if (!user.twoFactorEnabled) {
    let mustEnrol = false;
    try {
      const response = await fetch("/api/account/require-2fa");
      mustEnrol = response.ok &&
        ((await response.json()) as { require2fa?: boolean }).require2fa === true;
    } catch {
      // The backend guard still fails closed if the policy endpoint is unavailable.
    }
    if (mustEnrol) redirect(302, "/setup-2fa");
  }

  // Whose pictures to read depends on what the desktop app is connected to; everywhere else they are the server's own.
  const desktopRead = readJson<DesktopStatusView>(fetch, "/api/desktop/status", { local: process.env.PDMUX_DESKTOP_RUNTIME === "1" });
  const iconsRead = desktopRead.then(async ({ value }) => {
    const source = identityIconSource(value);
    return { source, list: await readJson<{ icons?: IdentityIconRef[] }>(fetch, `${source}/identity-icons`, {}) };
  });
  // The shared sessions are asked for alongside: with team sharing off the route answers 404 and is ignored.
  const [hosts, prefs, fleet, scope, desktop, capabilities, shared, icons] = await Promise.all([
    readJson<HostView[]>(fetch, "/api/hosts", []),
    readJson<PrefsView>(fetch, "/api/prefs", EMPTY_PREFS),
    readJson<FleetSettingsView>(fetch, "/api/fleet/settings", FLEET_FALLBACK),
    readJson<FleetScopeView>(fetch, "/api/fleet/scope", SCOPE_FALLBACK),
    desktopRead,
    readJson<{ teams?: boolean; appFlags?: Record<string, boolean> }>(fetch, "/api/account/capabilities", {}),
    readJson<{ sessions?: SharedSession[] }>(fetch, "/api/shares/sessions", {}),
    iconsRead,
  ]);
  const teamSharing = capabilities.value.appFlags?.teamSharing === true;

  // Any member may look at the fleet — they work on these machines every day. Who may
  // CHANGE it is the API's answer, not ours: an administrator anywhere, and anyone in
  // their own personal scope, where the fleet is their own machines. The rule needs the
  // active organization, which this loader cannot see (`locals.session` carries an id
  // and nothing else), so asking is also the only way to get it right. The screens hide
  // the controls that would answer 403; the API enforces it independently.
  //
  // `user` is re-stated (the root layout already carries it) because the redirect above
  // makes it non-null for everything in this group: the account screen hands it to a
  // component that requires a session, and a nullable type there would be a lie.
  /**
   * `prefsOk` distinguishes "this user has no saved layout" from "we could not ask".
   *
   * Both used to arrive as an empty `PrefsView`, and the shell then fell back to its
   * localStorage cache — which resurrected a layout that had been deliberately deleted and
   * wrote it back to the server. The cache is for an outage, not for overriding the truth.
   */
  /**
   * `hostsOk` distinguishes "this fleet has no hosts" from "we could not ask" — the
   * same distinction as `prefsOk`, and for a sharper reason. The layout is hydrated
   * against this list, and a slot whose host is absent is dropped; with the `[]`
   * fallback above, one failed request therefore reads as "every host was deleted"
   * and empties the user's grid, which the next interaction then saves. Twice on
   * 2026-07-27 that cost a full screen of terminals (`normalizeLayout`).
   */
  return {
    user: locals.user,
    desktopStatus: desktop.value,
    impersonating: Boolean(locals.session?.impersonatedBy),
    hosts: hosts.value,
    /** The icons a server administrator replaced; none when the list could not be read. */
    identityIcons: Array.isArray(icons.list.value.icons) ? icons.list.value.icons : [],
    /** Where those pictures are read (see `identityIconSource`). */
    identityIconSource: icons.source,
    hostsOk: hosts.ok,
    /** On the desktop app: what that list belongs to (`listed-hosts.ts`). */
    hostsFrom: hosts.from,
    /** First-paint hint only — see `looksLikePhone`. The media query owns this after hydration. */
    phoneHint: looksLikePhone(request),
    /** First-paint hint for the shell — see `stackedShellHint`. The media query owns it after hydration. */
    shellHint: stackedShellHint(request, cookies.get(SHELL_COOKIE)),
    prefs: prefs.value,
    prefsOk: prefs.ok,
    /** The layout this device chose (per user, see `activeLayoutCookie`); null opens the default. */
    activeLayout: cookies.get(activeLayoutCookie(locals.user.id, prefs.value.layoutSet)) ?? null,
    /**
     * Merged onto the defaults rather than passed through raw. The type says every
     * setting is present, and the settings screen seeds a form from it — so an API that
     * predates one of them must leave a default in the box, not the word `undefined`.
     * `readJson`'s fallback IS this object, so the merge is idempotent on failure.
     */
    fleet: { ...FLEET_SETTING_FALLBACK, ...fleet.value },
    /**
     * `fleetOk` distinguishes "these are the fleet's settings" from "we could not ask",
     * and only the settings screen can act on the difference — the cards read the
     * cadence either way, but a FORM seeded from the fallback is a screen full of
     * defaults that looks exactly like a screen full of the operator's values. Pressing
     * Save on it would write the defaults over whatever the fleet actually had.
     */
    fleetOk: fleet.ok,
    canManage: scope.value.canManage,
    /** Whether runs can start on this server: the approval inbox is drawn only then. Unknown is off. */
    workflowsEnabled: capabilities.value.appFlags?.workflowsEnabled === true,
    /** Whether pdmux may type into sessions on this server at all. Left out when it is not known: nothing is said of it then. */
    automationEnabled: capabilities.value.appFlags?.automationEnabled,
    /** Whether this server has teams: the account menu and the settings window then lead to them. */
    teams: capabilities.value.teams === true,
    /** Whether team sharing is on: those ways in then open a team on its Sharing tab. */
    teamSharing,
    /**
     * The hosts a pane may sit on include those a team reaches me only through a shared session; without
     * them a reload dropped such panes. Not known when the read failed: then no pane is dropped for it.
     */
    sharedSessions: teamSharing && Array.isArray(shared.value.sessions) ? shared.value.sessions : [],
    sharedSessionsOk: !teamSharing || shared.ok,
  };
};
