/** The work claim calls the browser makes; paths live here, not in components. */
import { api } from "#lib/api.js";
import { NO_SEEN, type ClaimListItem, type SeenOverlapsView } from "./types";

export const claimsApi = {
  list: async (): Promise<ClaimListItem[]> => (await api.get<{ claims: ClaimListItem[] }>("/claims")).claims,
  /** The claims and, apart from them, what pdmux found in the hosts' Git reports (docs/CLAIMS.md §9). */
  read: async (): Promise<{ claims: ClaimListItem[]; seen: SeenOverlapsView }> => {
    const answer = await api.get<{ claims: ClaimListItem[]; seen?: SeenOverlapsView }>("/claims");
    return { claims: answer.claims, seen: answer.seen ?? NO_SEEN };
  },
  /** An administrator's release of somebody else's claim; audited as forced. */
  forceRelease: (claimId: string): Promise<{ released: boolean; claimId: string }> =>
    api.post<{ released: boolean; claimId: string }>(`/claims/${encodeURIComponent(claimId)}/release`, { force: true }),
};
