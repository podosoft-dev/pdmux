import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostView } from "../src/lib/dashboard/types";

vi.mock("../src/lib/dashboard/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/dashboard/api")>()),
  hostsApi: { list: vi.fn() },
}));

const { hostsApi } = await import("../src/lib/dashboard/api");
const { FleetFeed } = await import("../src/lib/dashboard/fleet-feed.svelte");

class TestDocument extends EventTarget {
  visibilityState = "visible";
}
class TestSource {
  static last: TestSource;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  constructor(readonly url: string) { TestSource.last = this; }
  close(): void {}
  send(type: string): void { this.onmessage?.({ data: JSON.stringify({ type }) } as MessageEvent<string>); }
}

const reads = (): number => vi.mocked(hostsApi.list).mock.calls.length;
const changed = (): void => TestSource.last.send("hosts.changed");

/** A started feed whose own poll is a minute away, so every read counted here came from the stream. */
async function started(): Promise<InstanceType<typeof FleetFeed>> {
  const feed = new FleetFeed({ initialHosts: [], heartbeatSec: 60, includeHistory: false });
  feed.start();
  await vi.advanceTimersByTimeAsync(5_000);
  vi.mocked(hostsApi.list).mockClear();
  return feed;
}

/**
 * Every heartbeat of every host is a `hosts.changed`. One read for each spent two thirds of a
 * person's requests, and what was left did not cover opening a few pages.
 */
beforeEach((): void => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new TestDocument());
  vi.stubGlobal("EventSource", TestSource);
  vi.mocked(hostsApi.list).mockResolvedValue([]);
});

afterEach((): void => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.mocked(hostsApi.list).mockReset();
});

describe("[TC-PDWEB-611] notices of changed hosts share their reads", () => {
  it("reads at once for the first, at most six times for twenty in ten seconds, and once after the last", async () => {
    const feed = await started();

    changed();
    expect(reads()).toBe(1);
    for (let notice = 1; notice < 20; notice += 1) {
      await vi.advanceTimersByTimeAsync(500);
      changed();
    }
    const beforeTheEnd = reads();
    vi.mocked(hostsApi.list).mockResolvedValue([{ id: "late", enabled: true } as HostView]);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(reads()).toBe(beforeTheEnd + 1);
    expect(reads()).toBeLessThanOrEqual(6);
    expect(feed.hosts.map((row) => row.id)).toEqual(["late"]);

    // Nothing more was said, so nothing more is read.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads()).toBe(beforeTheEnd + 1);
    feed.stop();
  });
});

describe("[TC-PDWEB-612] only the notices wait", () => {
  it("reads at once for a person's action and for a resync while a notice waits", async () => {
    const feed = await started();
    changed();
    await vi.advanceTimersByTimeAsync(100);
    changed();
    expect(reads()).toBe(1);

    await feed.refresh();
    expect(reads()).toBe(2);
    TestSource.last.send("resync");
    expect(reads()).toBe(3);
    feed.stop();
  });

  it("drops the waiting read when the screen stops", async () => {
    const feed = await started();
    changed();
    await vi.advanceTimersByTimeAsync(100);
    changed();
    feed.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads()).toBe(1);
  });
});
