import { describe, expect, it } from "bun:test";
import type { KeyTeamsService } from "../people/key-teams.service";
import { ApiFleetGateway } from "./fleet-gateway";

describe("the team tools when the server fails", () => {
  it("[TC-PDMCP-503] answer every failure that is not the product's own with none of its words", async () => {
    // As Better Auth's adapter fails: an error that is none of the database layers' `publicToolError` knows.
    const failing = async (): Promise<never> => { throw new Error("words-of-the-database"); };
    const teams = { organizations: failing, createPlan: failing, create: failing, changePlan: failing, change: failing } as unknown as KeyTeamsService;
    const identity = { credential: "api-key", keyId: "k1", keyName: "deploy", userId: "u1", organizationId: "o1", effectiveTier: "admin" };
    type Parts = ConstructorParameters<typeof ApiFleetGateway>;
    const tools = new ApiFleetGateway(identity as unknown as Parts[0], { teams, audit: () => undefined } as unknown as Parts[1]).teams;
    const input = { teamId: "t1", add: ["u2"], remove: [] };
    for (const [tool, call] of Object.entries({
      organizations: () => tools.organizations(), createPlan: () => tools.createPlan("a"), create: () => tools.create("a"),
      membersPlan: () => tools.membersPlan(input), membersChange: () => tools.membersChange(input),
    })) {
      const said = await call().then(() => "no failure", (error: Error & { code?: string }) => `${error.code}: ${error.message}`);
      expect([tool, said]).toEqual([tool, "INTERNAL_ERROR: Internal server error"]);
    }
  });
});
