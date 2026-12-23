import { getContext, setContext } from "svelte";
import { SvelteMap } from "svelte/reactivity";

export type SettingsTab = "general" | "notifications" | "terminal" | "fleet" | "access" | "aiPrograms" | "httpConnections" | "hostCredentials" | "connection" | "advanced";
export interface SettingsDraft {
  readonly dirty: boolean;
  readonly valid: boolean;
  readonly busy: boolean;
  save(): Promise<boolean>;
  reset(): void;
}
const KEY = Symbol("settings-dialog");

export function provideSettings(lifecycle: { onOpen?: () => void; onClose?: () => void } = {}) {
  let open = $state(false);
  let active = $state<SettingsTab>("general");
  /**
   * Whether a tab was chosen, not just defaulted: on a phone the window opens on its tab list and
   * shows a tab's content once one is picked (or a link named one).
   */
  let picked = $state(false);
  /** A tab drew an editor in place of its list; the editor has its own Cancel and Save. */
  let subpage = $state(false);
  let target = $state<"local" | "server">("local");
  let saving = $state(false);
  const drafts = new SvelteMap<string, SettingsDraft>();
  const state = {
    get open() { return open; },
    get active() { return active; },
    get picked() { return picked; },
    get subpage() { return subpage; },
    setSubpage(value: boolean) { subpage = value; },
    /** Back to the tab list (a phone's back button). */
    unpick() { picked = false; },
    get target() { return target; },
    set target(value: "local" | "server") { target = value; },
    get dirty() { return [...drafts.values()].some(draft => draft.dirty); },
    get busy() { return saving || [...drafts.values()].some(draft => draft.busy); },
    get valid() { return [...drafts.values()].every(draft => !draft.dirty || draft.valid); },
    show(tab?: SettingsTab) { if (!open) lifecycle.onOpen?.(); active = tab ?? "general"; picked = tab !== undefined; open = true; },
    select(tab: SettingsTab) { active = tab; picked = true; },
    close() {
      if (saving) return;
      for (const draft of drafts.values()) draft.reset();
      lifecycle.onClose?.();
      open = false;
    },
    register(id: string, draft: SettingsDraft) {
      drafts.set(id, draft);
      return () => { if (drafts.get(id) === draft) drafts.delete(id); };
    },
    async save(): Promise<boolean> {
      if (state.busy || !state.valid) return false;
      saving = true;
      try {
        for (const draft of drafts.values()) if (draft.dirty && !await draft.save()) return false;
        return true;
      } finally { saving = false; }
    },
  };
  setContext(KEY, state);
  return state;
}
export type SettingsState = ReturnType<typeof provideSettings>;
export function useSettings(): SettingsState | undefined { return getContext(KEY); }

/** Old links and bookmarks use the same dialog without unmounting the dashboard. */
export function settingsLocation(url: URL): { tab: SettingsTab; target?: "server" } | null {
  const path = url.pathname;
  if (path === "/preferences") {
    const tab = url.searchParams.get("tab");
    return { tab: tab === "general" || tab === "advanced" ? tab : "terminal" };
  }
  if (path === "/settings") return { tab: "fleet", target: url.searchParams.get("scope") === "server" ? "server" : undefined };
  if (path === "/access") return { tab: "access" };
  if (path === "/connection") return { tab: "connection" };
  const tab = url.searchParams.get("preferences");
  if (["general", "notifications", "terminal", "fleet", "access", "aiPrograms", "httpConnections", "hostCredentials", "connection", "advanced"].includes(tab ?? "")) return { tab: tab as SettingsTab, target: url.searchParams.get("scope") === "server" ? "server" : undefined };
  return null;
}

/**
 * Hosts were a settings tab until the 2026-12 redesign; they are a page now (contract §7). An old
 * link that opened the tab — `?preferences=hosts`, with `&host=<id>` for one host — goes to it.
 */
export function hostsAddress(url: URL): string | null {
  if (url.searchParams.get("preferences") !== "hosts") return null;
  const host = url.searchParams.get("host");
  return host ? `/hosts/${encodeURIComponent(host)}` : "/hosts";
}
