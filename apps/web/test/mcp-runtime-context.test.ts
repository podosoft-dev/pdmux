import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { needsRuntimeContext } from "../src/lib/server/runtime-context";

const MCP_ROUTE = fileURLToPath(new URL("../src/routes/mcp", import.meta.url));

function mcpRequest(method: string) {
  const url = new URL("/mcp", "https://pdmux.example");
  return {
    url,
    route: { id: "/mcp" },
    request: new Request(url, {
      method,
      headers: { accept: "application/json, text/event-stream", authorization: "Bearer pdk_test" },
    }),
    isDataRequest: false,
    isRemoteRequest: false,
  };
}

describe("the MCP endpoint", () => {
  it("[TC-PDMCP-108] is proxied without the session and site lookups a page needs", () => {
    // The API authenticates /mcp itself (a bearer key, no cookie). Before /mcp was listed
    // in APP_ASSET_PATHS, every MCP call made the web server ask the API for the site
    // settings and a session first; that lookup counts against the auth rate limit, and a
    // 429 on it turned into a 503 for the MCP client (review stack, 2026-12-11).
    const route = { id: "/mcp", page: false, endpoint: true };
    for (const method of ["POST", "GET", "DELETE"]) {
      expect(needsRuntimeContext(mcpRequest(method), { route }), method).toBe(false);
    }
  });

  it("[TC-PDMCP-108] stays an endpoint: a page under /mcp would render without its session", () => {
    expect(existsSync(MCP_ROUTE)).toBe(true);
    expect(readdirSync(MCP_ROUTE).filter((name) => name.startsWith("+page"))).toEqual([]);
  });
});
