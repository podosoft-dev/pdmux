/** The work claim calls the browser makes; paths live here, not in components. */
import { api } from "#lib/api.js";
import type { ClaimListItem } from "./types";

export const claimsApi = {
  list: async (): Promise<ClaimListItem[]> => (await api.get<{ claims: ClaimListItem[] }>("/claims")).claims,
  /** An administrator's release of somebody else's claim; audited as forced. */
  forceRelease: (claimId: string): Promise<{ released: boolean; claimId: string }> =>
    api.post<{ released: boolean; claimId: string }>(`/claims/${encodeURIComponent(claimId)}/release`, { force: true }),
};
