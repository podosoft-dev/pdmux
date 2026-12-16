import { describe, expect, it } from "bun:test";
import { refusesKey } from "./person-only-routes";

describe("what only a person does in an organization", () => {
  it("[TC-PDAUTO-217] a key of no tier chooses who is in a team, however the path is written", () => {
    const asked = (path: string, headers: Record<string, string> = { "x-api-key": "pdk_a-key" }): boolean =>
      refusesKey(new Request(`http://localhost${path}`, { headers }));
    for (const path of ["/account/team-candidates?teamId=t", "/account/team-member", "/account/team-member/", "//account/team-manager", "/Account/Team-Manager", "/account/%74eam-member", "/account%2fteam-member"]) {
      expect([path, asked(path)]).toEqual([path, true]);
      expect([path, asked(path, { cookie: "login=1" })]).toEqual([path, false]);
    }
    // What a member may read there, a key may.
    for (const path of ["/account/teams", "/account/team-members?teamId=t"]) expect([path, asked(path)]).toEqual([path, false]);
  });
});
