import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalObjectStore, MemoryCacheStore } from "@podosoft/podokit-runtime";
import { LocalJobProvider } from "./jobs";

let temporaryDirectory: string | undefined;

afterEach(async () => {
  if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  temporaryDirectory = undefined;
});

describe("[TC-PDDESKTOP-003] embedded runtime providers", () => {
  it("expires cache values and increments a fixed window", async () => {
    let now = 0;
    const cache = new MemoryCacheStore({ maxEntries: 2, now: () => now });
    await cache.set("value", "one", { ttlMs: 1_000 });
    expect(await cache.get("value")).toBe("one");
    now = 1_001;
    expect(await cache.get("value")).toBeNull();
    expect((await cache.incrementFixedWindow("limit", { windowMs: 10_000, limit: 5 })).count).toBe(1);
    expect((await cache.incrementFixedWindow("limit", { windowMs: 10_000, limit: 5 })).count).toBe(2);
    cache.close();
  });

  it("stores local objects atomically and rejects traversal", async () => {
    temporaryDirectory = await mkdtemp(join(tmpdir(), "pdmux-storage-"));
    const storage = new LocalObjectStore({ rootDirectory: temporaryDirectory });
    await storage.put("git/detail.json", '{"ok":true}', { contentType: "application/json" });
    const object = await storage.get("git/detail.json");
    expect(object ? await new Response(object.body).text() : null).toBe('{"ok":true}');
    expect(await storage.exists("git/detail.json")).toBe(true);
    await expect(storage.put("../escape", "no")).rejects.toThrow("safe relative path");
  });

  it("executes local jobs in-process and retains their result", async () => {
    const jobs = new LocalJobProvider();
    jobs.register("demo", "uppercase", ({ data }) => String(data.text).toUpperCase());
    const created = await jobs.enqueue("demo", "uppercase", { text: "desktop" });
    await Bun.sleep(5);
    const completed = await jobs.get("demo", created.id);
    expect(completed).toEqual({ id: created.id, state: "completed", result: "DESKTOP" });
    await jobs.close();
  });

  it("runs a daily repeat soon after the start instead of a day later", async () => {
    // The desktop shell rarely stays open for 24 hours; waiting a full interval meant
    // the daily stale-host sweep never ran there at all.
    const jobs = new LocalJobProvider({ firstRunDelayMs: 5 });
    let runs = 0;
    jobs.register("maintenance", "sweep", () => { runs += 1; });
    jobs.repeat("maintenance", "sweep", {}, { id: "sweep", cron: "0 3 * * *", intervalMs: 24 * 60 * 60 * 1_000 });
    await Bun.sleep(40);
    expect(runs).toBe(1);
    await jobs.close();
  });

  it("drops the oldest finished jobs past the retention limit", async () => {
    const jobs = new LocalJobProvider({ retainFinished: 2 });
    jobs.register("demo", "echo", ({ data }) => data.value);
    const created = [];
    for (let value = 0; value < 5; value += 1) created.push(await jobs.enqueue("demo", "echo", { value }));
    await Bun.sleep(5);
    expect(await jobs.get("demo", created[0]!.id)).toBeNull();
    expect(await jobs.get("demo", created[4]!.id)).toEqual({ id: created[4]!.id, state: "completed", result: 4 });
    await jobs.close();
  });
});
