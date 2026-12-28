import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import { createPdmuxMcpServer, type PdmuxFleetGateway, type PdmuxTier } from "../src/index.js";

/** What a client can send to the icon tools, and what reaches the gateway. */

async function connect(tier: PdmuxTier): Promise<{ client: Client; calls: unknown[][] }> {
  const calls: unknown[][] = [];
  const note = (...call: unknown[]): Promise<object> => {
    calls.push(call);
    return Promise.resolve({});
  };
  const gateway = {
    identityIcons: () => note("identityIcons"),
    identityIconSet: (...args: unknown[]) => note("identityIconSet", ...args),
    identityIconReset: (...args: unknown[]) => note("identityIconReset", ...args),
  };
  const server = createPdmuxMcpServer({ mode: "fleet", gateway: gateway as unknown as PdmuxFleetGateway, scopeLabel: "my fleet", origin: "https://pdmux.example.test", tier });
  const client = new Client({ name: "contract", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, calls };
}

describe("icon tools", () => {
  it("[TC-PDHOST-150] pass what they take to the gateway, the light picture unless dark is named", async () => {
    const { client, calls } = await connect("admin");
    for (const [name, args] of [
      ["identity_icons_list", {}],
      ["identity_icon_set", { key: "ubuntu", image: "data:image/png;base64,AAAA" }],
      ["identity_icon_set", { key: "ubuntu", theme: "dark", image: "data:image/png;base64,BBBB" }],
      ["identity_icon_reset", { key: "ubuntu" }],
      ["identity_icon_reset", { key: "ubuntu", theme: "dark" }],
    ] as const) {
      expect((await client.callTool({ name, arguments: args })).isError ?? false, name).toBe(false);
    }
    expect(calls).toEqual([
      ["identityIcons"],
      ["identityIconSet", "ubuntu", "light", "data:image/png;base64,AAAA"],
      ["identityIconSet", "ubuntu", "dark", "data:image/png;base64,BBBB"],
      ["identityIconReset", "ubuntu", undefined],
      ["identityIconReset", "ubuntu", "dark"],
    ]);
  });

  it("[TC-PDHOST-150] refuse a theme there is none of and a picture too long, before the gateway", async () => {
    const { client, calls } = await connect("admin");
    for (const [name, args] of [
      ["identity_icon_set", { key: "ubuntu", theme: "sepia", image: "data:image/png;base64,AAAA" }],
      ["identity_icon_set", { key: "ubuntu", image: "x".repeat(131_201) }],
      ["identity_icon_set", { key: "ubuntu" }],
      ["identity_icon_reset", { key: "ubuntu", theme: "sepia" }],
    ] as const) {
      expect((await client.callTool({ name, arguments: args })).isError, name).toBe(true);
    }
    expect(calls).toEqual([]);
  });
});
