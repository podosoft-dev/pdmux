import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import { fmt } from "#lib/i18n/index.js";
import { loadMessages, type Messages } from "#lib/i18n/messages.js";
import type { ClaimListItem } from "../types";
import HomeClaims from "./home-claims.svelte";

const page = vi.hoisted(() => ({ data: {} as { locale?: string; messages?: Messages } }));
vi.mock("$app/state", () => ({ page }));

const NOW = Date.parse("2026-12-14T12:00:00Z");
const owner = (name: string) => ({ hostId: "h1", hostLabel: "build-01", backend: "tmux" as const, sessionId: null, tmuxId: "$1", runId: null, name });

function claim(id: string, overlaps: ClaimListItem["overlaps"] = []): ClaimListItem {
  const at = new Date(NOW - 5 * 60_000).toISOString();
  return { id, repo: "org/app", issue: `PD-${id}`, branch: "feat/x", paths: ["src/**"], stage: "review", revision: 1, owner: owner(`s${id}`), createdAt: at, updatedAt: at, expiresAt: at, overlaps };
}
const overlapWith = (name: string): ClaimListItem["overlaps"][number] => ({ claimId: `o-${name}`, repo: "org/app", issue: null, branch: null, stage: "plan", owner: owner(name), pairs: [{ mine: "src/**", theirs: "src/a.ts" }], truncated: false });

async function draw(claims: ClaimListItem[], canManage: boolean, locale = "en"): Promise<string> {
  page.data = { locale, messages: await loadMessages(locale) };
  return render(HomeClaims, { props: { claims, now: NOW, canManage, variant: "card", onReleased: () => {} } }).body;
}

const count = (body: string, needle: string): number => body.split(needle).length - 1;

describe("[TC-PDWEB-150] the home claim rows", () => {
  it("[TC-PDWEB-150] offers the release only to somebody who manages the fleet", async () => {
    const claims = [claim("1"), claim("2")];
    expect(count(await draw(claims, true), 'data-testid="home-claim-release"')).toBe(2);
    expect(count(await draw(claims, false), 'data-testid="home-claim-release"')).toBe(0);
  });

  it("[TC-PDWEB-150] colours only the overlap chip, and names the other session in it", async () => {
    const body = await draw([claim("1", [overlapWith("docs")]), claim("2")], true);
    expect(count(body, 'data-pdmux-overlap="yes"')).toBe(1);
    expect(body).toContain("Overlaps docs");
    // One coloured thing on the whole list: the warning chip of the overlapping row.
    expect(body.match(/text-status-\w+/g)).toEqual(["text-status-warning"]);
    // The stage is a plain word, the paths a count.
    expect(body).toContain("Reviewing");
    expect(body).toContain("Paths: 1");
    expect(body).toContain("Updated 5m ago");
  });

  it("[TC-PDWEB-150] draws eight rows and a way to see the rest in place", async () => {
    const claims = Array.from({ length: 11 }, (_, i) => claim(String(i + 1)));
    const body = await draw(claims, false, "ko");
    expect(count(body, 'data-testid="home-claim"')).toBe(8);
    expect(body).toContain(fmt((await loadMessages("ko")).claims.showAll, { n: 11 }));
    expect(count(await draw(claims.slice(0, 8), false), 'data-testid="home-claims-show-all"')).toBe(0);
  });
});
