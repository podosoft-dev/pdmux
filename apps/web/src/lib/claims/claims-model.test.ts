import { describe, expect, it } from "vitest";
import { fmt } from "#lib/i18n/index.js";
import { CLAIM_STAGES } from "@pdmux/core";
import en from "#lib/i18n/catalogs/app/en.json";
import ko from "#lib/i18n/catalogs/app/ko.json";
import { CLAIM_ROWS, claimGroups, claimOverlapWords, claimOwnerWords, claimStageWord, visibleClaimGroups } from "./claims-model";
import type { ClaimListItem } from "./types";

const owner = (name: string, hostLabel: string | null = "build-01") => ({ hostId: "h", hostLabel, backend: "tmux" as const, sessionId: null, tmuxId: "$1", runId: null, name });

function claim(id: string, repo: string, updatedAt: string, overlaps: ClaimListItem["overlaps"] = []): ClaimListItem {
  return { id, repo, issue: null, branch: null, paths: [], stage: "implement", revision: 1, owner: owner(`s-${id}`), createdAt: updatedAt, updatedAt, expiresAt: updatedAt, overlaps };
}

const overlap = (name: string): ClaimListItem["overlaps"][number] => ({ claimId: `o-${name}`, repo: "x", issue: null, branch: null, stage: "plan", owner: owner(name), pairs: [{ mine: "a", theirs: "*" }], truncated: false });

describe("[TC-PDWEB-148] a claim's words come from one place", () => {
  it("[TC-PDWEB-148] names every stage in one word in both languages", () => {
    for (const copy of [en.claims, ko.claims]) {
      const words = CLAIM_STAGES.map((stage) => claimStageWord(stage, copy));
      expect(new Set(words).size).toBe(CLAIM_STAGES.length);
      for (const word of words) expect(word).toMatch(/^\S+$/);
    }
    // The word is the catalogue's, per language.
    expect(claimStageWord("review", ko.claims)).toBe(ko.claims.stage.review);
    expect(claimStageWord("review", ko.claims)).not.toBe(claimStageWord("review", en.claims));
    expect(claimStageWord("merge", en.claims)).toBe("Merging");
  });

  it("[TC-PDWEB-148] names the other session in the overlap chip, and how many more", () => {
    expect(claimOverlapWords(claim("a", "r", "2026-12-14T00:00:00Z"), en.claims)).toBeNull();
    expect(claimOverlapWords(claim("a", "r", "2026-12-14T00:00:00Z", [overlap("docs")]), en.claims)).toBe("Overlaps docs");
    expect(claimOverlapWords(claim("a", "r", "2026-12-14T00:00:00Z", [overlap("docs"), overlap("api"), overlap("ci")]), ko.claims)).toBe(fmt(ko.claims.overlapsMore, { session: "docs", n: 2 }));
    expect(claimOverlapWords(claim("a", "r", "2026-12-14T00:00:00Z", [overlap("docs"), overlap("api"), overlap("ci")]), en.claims)).toBe("Overlaps docs +2");
    expect(claimOwnerWords(owner("api"), ko.claims)).toBe("api (build-01)");
    expect(claimOwnerWords(owner("api", null), en.claims)).toBe("api");
  });
});

describe("[TC-PDWEB-149] claims are grouped by repository and cut at eight rows", () => {
  it("[TC-PDWEB-149] groups without letter case, puts an overlapping repository first, then the newest", () => {
    const groups = claimGroups([
      claim("1", "org/old", "2026-12-14T01:00:00Z"),
      claim("2", "Org/App", "2026-12-14T02:00:00Z"),
      claim("3", "org/app", "2026-12-14T03:00:00Z"),
      claim("4", "org/hot", "2026-12-14T00:00:00Z", [overlap("x")]),
    ]);
    expect(groups.map((group) => [group.repo, group.claims.map((item) => item.id)])).toEqual([
      ["org/hot", ["4"]],
      ["org/app", ["3", "2"]],
      ["org/old", ["1"]],
    ]);
  });

  it("[TC-PDWEB-149] shows eight rows across the groups, and everything once asked", () => {
    const claims = Array.from({ length: 11 }, (_, i) => claim(String(i), i < 6 ? "org/a" : "org/b", `2026-12-14T${String(10 + i).padStart(2, "0")}:00:00Z`));
    const groups = claimGroups(claims);
    const cut = visibleClaimGroups(groups, CLAIM_ROWS, false);
    expect(CLAIM_ROWS).toBe(8);
    expect(cut.hidden).toBe(3);
    expect(cut.groups.map((group) => group.claims.length)).toEqual([5, 3]);
    expect(visibleClaimGroups(groups, CLAIM_ROWS, true)).toEqual({ groups, hidden: 0 });
    expect(visibleClaimGroups(groups.slice(0, 1), CLAIM_ROWS, false).hidden).toBe(0);
  });
});
