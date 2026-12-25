import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SECRET_REQUEST_KINDS } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import { createPdmuxMcpServer, SECRETS_NOT_ASKED_FOR, type PdmuxFleetGateway, type PdmuxTier } from "../src/index.js";

async function connect(tier: PdmuxTier): Promise<{ client: Client; asked: unknown[] }> {
  const asked: unknown[] = [];
  const answer = async (input: unknown): Promise<unknown> => { asked.push(input); return { id: "r-1" }; };
  const gateway = { secretRequests: { request: answer, status: answer } } as unknown as PdmuxFleetGateway;
  const server = createPdmuxMcpServer({ mode: "fleet", gateway, scopeLabel: "your machines", origin: "https://pdmux.example", tier, canApprove: false });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "contract", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, asked };
}

const HEADER = { kind: "http-connection-header", target: "hub", settings: { header: "Authorization" } };

describe("asking a person for a secret value", () => {
  it("[TC-PDMCP-535] has no place for a value: whatever is sent beside kind, target and settings never reaches the server", async () => {
    const { client, asked } = await connect("admin");
    const tool = (await client.listTools()).tools.find(({ name }) => name === "secret_request");
    expect([Object.keys(tool?.inputSchema.properties ?? {}).sort(), tool?.inputSchema.additionalProperties]).toEqual([["kind", "settings", "target"], false]);
    expect(tool?.description).toContain("Never ask for a secret in the conversation");

    await client.callTool({ name: "secret_request", arguments: HEADER });
    expect(asked).toEqual([HEADER]);
    for (const more of [{ value: "tk_1" }, { note: "paste it here" }, { kind: "another" }]) {
      const refused = await client.callTool({ name: "secret_request", arguments: { ...HEADER, ...more } });
      expect([refused.isError, JSON.stringify(refused.content).includes("tk_1")]).toEqual([true, false]);
    }
    expect(asked).toHaveLength(1);
  });

  it("[TC-PDMCP-555] the secrets of sign-in providers and the mail server cannot be asked for, and the refusal and the description say why", async () => {
    const { client, asked } = await connect("admin");
    const tool = (await client.listTools()).tools.find(({ name }) => name === "secret_request");
    for (const kind of ["oauth-provider", "smtp"]) {
      const refused = await client.callTool({ name: "secret_request", arguments: { kind, target: "google", settings: {} } });
      expect(refused.isError).toBe(true);
      for (const text of [JSON.stringify(refused.content), tool?.description]) expect(text).toContain(SECRETS_NOT_ASKED_FOR);
    }
    expect(SECRETS_NOT_ASKED_FOR).toMatch(/OAuth.*SMTP.*every account.*password reset mail.*admin Settings page/);
    expect(asked).toEqual([]);
  });

  it("[TC-PDMCP-557] every kind the server takes is explained, and that a new webhook address is shown to the person alone", async () => {
    const { client } = await connect("admin");
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === "secret_request");
    for (const kind of SECRET_REQUEST_KINDS) expect(tool?.description).toContain(kind);
    expect(tool?.description).toContain("hosts:credentials");
    expect(tools.find(({ name }) => name === "secret_request_status")?.description).toContain("workflow-webhook");
  });

  it("[TC-PDMCP-536] every tier hears how a request stands, and the description names every state", async () => {
    for (const tier of ["read", "operate", "admin"] as const) {
      const { client, asked } = await connect(tier);
      const { tools } = await client.listTools();
      expect([tier, tools.some(({ name }) => name === "secret_request")]).toEqual([tier, tier === "admin"]);
      const status = tools.find(({ name }) => name === "secret_request_status");
      for (const state of ["waiting", "stored", "expired", "replaced", "address-changed", "target-gone", "key-unusable"]) expect(status?.description).toContain(state);
      await client.callTool({ name: "secret_request_status", arguments: { id: "r-1" } });
      expect(asked).toEqual(["r-1"]);
    }
  });
});
