import type { GitBlob } from "@pdmux/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FLEET_SETTING_FALLBACK } from "../src/lib/dashboard/fleet-settings";
import { FILE_CACHE_TTL_MS, GitFileCache } from "../src/lib/dashboard/git-file-cache.svelte";
import { ShellState, type ShellSeed } from "../src/lib/dashboard/shell-state.svelte";

/**
 * The server renders the shell for every page of the dashboard and destroys nothing
 * afterwards. A timer started while it renders therefore never stops: it keeps that
 * page's state in memory, and it keeps the web server running after SIGTERM, once the
 * last answer is out and nothing else is left to wait for.
 */

const SEED: ShellSeed = {
  hosts: [],
  prefs: { layouts: [], hostPrefs: {} },
  fleet: FLEET_SETTING_FALLBACK,
  relayMessages: {},
};

const BLOB = { path: "README.md", lines: ["one line"] } as unknown as GitBlob;

beforeEach((): void => { vi.useFakeTimers(); });
afterEach((): void => { vi.useRealTimers(); });

describe("[TC-PDWEB-484] nothing a page starts on the server outlives its rendering", () => {
  it("creates the shell without a timer", () => {
    // `browser` is false in these tests, as it is while the server renders.
    new ShellState(SEED);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sweeps the opened files on a timer only while some are held", () => {
    const cache = new GitFileCache();
    expect(vi.getTimerCount()).toBe(0);

    cache.putBlob("repo", "sha", "README.md", BLOB);
    cache.putBlob("repo", "sha", "LICENSE", BLOB);
    expect(vi.getTimerCount()).toBe(1);

    // Nobody reads them again: the timer drops them, and then itself.
    vi.advanceTimersByTime(FILE_CACHE_TTL_MS + 60_000);
    expect(cache.size()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    cache.putBlob("repo", "sha", "README.md", BLOB);
    expect(vi.getTimerCount()).toBe(1);
    cache.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });
});
