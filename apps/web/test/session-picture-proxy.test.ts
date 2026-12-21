import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PICTURE_MAX_BYTES, PICTURE_REFUSALS } from "@pdmux/core";
import type { RequestEvent } from "@sveltejs/kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { POST as proxyApi } from "../src/routes/api/[...path]/+server";

/**
 * A picture on its way to a terminal session through the web server: the real proxy with the real lists, and the ceiling
 * each deployment sets in front of it.
 */

const URL_OF_PICTURE = "https://dash.example.com/api/terminal/host-1/sessions/picture?backend=native&sessionId=s1";
const post = (bytes: number): Promise<Response> => {
  const request = new Request(URL_OF_PICTURE, { method: "POST", body: new Uint8Array(bytes) });
  return Promise.resolve(proxyApi({ request, url: new URL(request.url), getClientAddress: () => "203.0.113.7" } as unknown as RequestEvent));
};

describe("a picture through the web server", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("[TC-PDTERM-294] the proxy passes 10 MiB on and refuses one byte more without asking the API", async () => {
    const passed: number[] = [];
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      passed.push((await new Response(init?.body).arrayBuffer()).byteLength);
      return Response.json({ path: "/home/owner/.cache/pdmux-images/a.png" });
    });
    expect((await post(PICTURE_MAX_BYTES)).status).toBe(200);
    const refused = await post(PICTURE_MAX_BYTES + 1);
    const { error } = (await refused.json()) as { error: { code: string } };
    expect([refused.status, error.code, passed]).toEqual([413, "PAYLOAD_TOO_LARGE", [PICTURE_MAX_BYTES]]);
  });

  it("[TC-PDTERM-294] the proxy waits longer for the answer than the API gives the host, which is 50 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let cut = false;
    vi.stubGlobal("fetch", (_input: RequestInfo | URL, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => { cut = true; reject(init.signal?.reason); });
    }));
    const answer = post(8);
    await vi.advanceTimersByTimeAsync(55_000);
    expect(cut).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([cut, (await answer).status]).toEqual([true, 504]);
  });

  it("[TC-PDTERM-294] every deployment's ceiling for a web request lets such a picture through", () => {
    const root = resolve(__dirname, "../../..");
    for (const file of ["apps/web/Dockerfile", ".env.example", "infra/docker/selfhost.compose.yml", "infra/k3s/configmap.yaml", "apps/desktop/src/stack-manager.ts"]) {
      const said = /^\s*(?:ENV )?BODY_SIZE_LIMIT(?:=|: )"?(\d+)M\b/m.exec(readFileSync(resolve(root, file), "utf8"))?.[1];
      expect([file, Number(said) * 1024 * 1024 > PICTURE_MAX_BYTES]).toEqual([file, true]);
    }
  });

  it("[TC-PDTERM-294] every refusal of the route has a sentence in both languages", () => {
    for (const catalog of [en, ko]) {
      const { FAILED, ...said } = catalog.dash.terminal.picture.problems;
      expect(FAILED).not.toBe("");
      expect(Object.keys(said).sort()).toEqual([...PICTURE_REFUSALS].sort());
      expect(Object.values(said).filter((text) => text.trim() === "")).toEqual([]);
    }
  });
});
