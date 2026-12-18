import type { AccessDecision, NeededLevel } from "../fleet/access";
import { resolveScopeId, type ScopedSession } from "../fleet/session-scope";

/**
 * The access decision for a world where every host the fakes answer for is in the caller's own scope:
 * what `AccessService` answers for such a host (its scope, level `home`, `via: "own"`), so a route keeps
 * today's behaviour and its own guards decide. `calls` lists the levels the routes asked for.
 */
export function ownScopeAccess(): { host(session: ScopedSession, hostId: string, need: NeededLevel): Promise<AccessDecision>; calls: { hostId: string; need: NeededLevel }[] } {
  const calls: { hostId: string; need: NeededLevel }[] = [];
  return {
    calls,
    host: async (session, hostId, need) => {
      calls.push({ hostId, need });
      return { homeScope: resolveScopeId(session), level: "home", via: "own" };
    },
  };
}
