import type { HostView } from "../../src/lib/dashboard/types";
import { host as base, NOW } from "../page-hints-ui/shell";
import { FLEET } from "./fleet";

/** The fleet of `fleet.ts` as `GET /hosts` lists it, behind the shell these pages read. */
export const hosts: HostView[] = FLEET.map(({ id, label, tags, connected, enabled = true, desktop = false }) => ({
  ...base, id, label, tags, connected, online: connected, enabled, vm: null, ...(desktop ? { origin: { kind: "desktop", device: "laptop" } } : {}),
}) as unknown as HostView);

const query = new URLSearchParams(location.search);
/** What the fleet stream tells the page: a test sends the window `credentials-changed`. */
const onCredentialsChanged = (listener: () => void): (() => void) => {
  window.addEventListener("credentials-changed", listener);
  return () => window.removeEventListener("credentials-changed", listener);
};
const shell = {
  feed: { onCredentialsChanged, now: NOW, hosts: query.has("nohosts") ? [] : hosts, error: null, refresh: async (): Promise<void> => undefined },
  layout: { sidebarOpen: true, mode: "single", slots: [] },
  listFloating: false,
  notes: { of: () => undefined },
  toggleList: (): void => undefined,
  /** As the shell does it, without the layout there is none of here. */
  removeHost: async (id: string): Promise<string[]> => {
    const response = await fetch(`/api/hosts/${id}`, { method: "DELETE" });
    return ((await response.json()) as { credentialsLeft?: string[] }).credentialsLeft ?? [];
  },
};
export const useShellState = (): typeof shell => shell;
