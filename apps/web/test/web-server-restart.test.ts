import { ApiError } from "@podosoft/podokit-api-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostView } from "../src/lib/dashboard/types";

vi.mock("../src/lib/dashboard/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/dashboard/api")>()),
  hostsApi: { list: vi.fn() },
}));

const { hostsApi } = await import("../src/lib/dashboard/api");
const { FleetFeed } = await import("../src/lib/dashboard/fleet-feed.svelte");

let serverUp = true;

/** As Chromium: a stream that ends, or an answer other than 200, is an `error`. */
class Source {
  static opened: Source[] = [];
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    Source.opened.push(this);
    setTimeout(() => {
      if (serverUp) this.onmessage?.({ data: '{"type":"ready"}' } as MessageEvent<string>);
      else this.onerror?.();
    }, 1);
  }
  close(): void { this.closed = true; }
}

class Page extends EventTarget { visibilityState = "visible"; }

const host = (id: string, label: string): HostView => ({ id, label, enabled: true, online: true, sessions: [] }) as unknown as HostView;

beforeEach((): void => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new Page());
  vi.stubGlobal("EventSource", Source);
});
afterEach((): void => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(hostsApi.list).mockReset();
  Source.opened = [];
  serverUp = true;
});

describe("[TC-PDWEB-485] an open page goes on when the web server has come back", () => {
  it("dials its stream again through the refusals and reads the fleet again, without a page load", async () => {
    vi.mocked(hostsApi.list).mockResolvedValue([host("h1", "before")]);
    const feed = new FleetFeed({ initialHosts: [host("h1", "before")], includeHistory: false, heartbeatSec: 15 });
    feed.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(feed.connection.state).toBe("online");

    // The server was told to stop: it ends the stream, and the gateway answers 502 from then on.
    serverUp = false;
    vi.mocked(hostsApi.list).mockRejectedValue(new ApiError("BAD_GATEWAY", "Bad Gateway", 502));
    Source.opened.at(-1)?.onerror?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(feed.connection.state).not.toBe("online");
    expect(feed.hosts.map((row) => row.label)).toEqual(["before"]);
    expect(Source.opened.at(-1)?.closed).toBe(true);

    // The next server answers. The longest wait between two tries is 30 seconds.
    serverUp = true;
    vi.mocked(hostsApi.list).mockResolvedValue([host("h1", "after")]);
    await vi.advanceTimersByTimeAsync(30_010);
    expect(feed.connection.state).toBe("online");
    expect(feed.hosts.map((row) => row.label)).toEqual(["after"]);
    expect(Source.opened.at(-1)?.closed).toBe(false);
    feed.stop();
  });
});
