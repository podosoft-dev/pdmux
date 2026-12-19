import { describe, expect, it } from "bun:test";

import type { HostListChange } from "../hosts/hosts.service";
import { hostListChanged } from "./host-change";

/** What one change of the host list says, in order. */
function told(type: HostListChange["type"]): string[] {
  const said: string[] = [];
  const leaves = (what: string) => ({ hostLeft: async (hostId: string, scopeId: string) => { said.push(`${what} ${hostId} left ${scopeId}`); } });
  hostListChanged({ type, hostId: "h1", scopeId: "org-a" }, {
    publish: (event) => { said.push(event.type); },
    publishClaimsChanged: (scopeId) => { said.push(`claims.changed ${scopeId}`); },
    publishNotesChanged: (scopeId) => { said.push(`notes.changed ${scopeId}`); },
  }, leaves("claims"), leaves("notes"));
  return said;
}

describe("[TC-PDCOORD-147] a change of the host list reaches the screens of claims and notes", () => {
  it("[TC-PDCOORD-147] a removed host and a renamed one have both read again, and a moved one ends what it had there", () => {
    for (const type of ["host.removed", "host.edited"] as const) expect(told(type)).toEqual([type, "claims.changed org-a", "notes.changed org-a"]);
    expect(told("host.moved")).toEqual(["host.moved", "claims h1 left org-a", "notes h1 left org-a"]);
    for (const type of ["host.created", "host.reordered"] as const) expect(told(type)).toEqual([type]);
  });
});
