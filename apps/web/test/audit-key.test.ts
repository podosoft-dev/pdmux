import { expect, it } from "vitest";
import { auditKeyName } from "../src/lib/audit-key";

it("[TC-PDMCP-469] the audit page reads the key a row names, and none for what a person did", () => {
  expect(auditKeyName({ metadata: { apiKey: { id: "k1", name: "deploy" } } })).toBe("deploy");
  expect(auditKeyName({ metadata: { credential: "api-key", keyName: "deploy" } })).toBe("deploy");
  for (const entry of [{}, { metadata: null }, { metadata: { shareId: "s1" } }, { metadata: { apiKey: { id: "k1", name: null } } }]) {
    expect(auditKeyName(entry)).toBeNull();
  }
});

it("[TC-PDMCP-469] the audit page calls an MCP token's row no API key's", () => {
  expect(auditKeyName({ metadata: { credential: "mcp-token", tokenId: "t1", keyName: "laptop" } })).toBeNull();
  expect(auditKeyName({ metadata: { tokenId: "t1", keyName: "laptop" } })).toBeNull();
});
