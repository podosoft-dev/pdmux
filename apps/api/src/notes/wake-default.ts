import type { FleetSettingsService } from "../fleet/fleet-settings.service";

/** Since when the default lets a note wake a session, in ms: `wake` for the wake itself, `input` for the default it needs under it. */
export interface WakeDefaultSince {
  wake: number;
  input: number;
}

/**
 * Since when a session nobody chose for is woken by a note, in one organization: the last time one of these was switched so
 * that it can be: the wake's default on, the pause ended, automated input on for the server.
 *
 * ⚠ WHAT WAITED BEFORE THAT MOMENT WAKES NOBODY BY THE DEFAULT. Otherwise one click would start every idle AI CLI of the
 * organization at once, for notes as old as they are kept. What was never switched has been as it is all along, and a
 * moment that cannot be read is later than every note.
 */
export function wakeDefaultSince(
  settings: Pick<FleetSettingsService, "changedAt">,
  serverSince: () => Promise<number | null>,
): (organizationId: string) => Promise<WakeDefaultSince> {
  return async (organizationId) => {
    const [changed, server] = await Promise.all([settings.changedAt(organizationId), serverSince()]);
    return {
      wake: Math.max(server ?? Infinity, changed.get("automationPaused") ?? 0, changed.get("wakeOnNotesDefault") ?? 0),
      input: changed.get("automatedInputDefault") ?? 0,
    };
  };
}
