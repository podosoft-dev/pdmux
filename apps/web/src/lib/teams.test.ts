import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import { addTeamMember, findTeamCandidates, listTeamMembers, removeTeamMember, setTeamManager, teamErrorMessage } from "./teams";

function recorder(): { calls: unknown[][]; client: Parameters<typeof call>[0] } {
  const calls: unknown[][] = [];
  const send = (method: string) => <T>(...args: unknown[]): Promise<T> => {
    calls.push([method, ...args]);
    return Promise.resolve(undefined as unknown as T);
  };
  return { calls, client: { get: send("get"), post: send("post"), put: send("put"), del: send("del") } };
}

type Client = Parameters<typeof listTeamMembers>[0] &
  Parameters<typeof addTeamMember>[0] &
  Parameters<typeof setTeamManager>[0] &
  Parameters<typeof removeTeamMember>[0];

async function call(client: Client): Promise<void> {
  await listTeamMembers(client, { id: "t&1", organizationId: "o 1" });
  await findTeamCandidates(client, "t1", "  ");
  await findTeamCandidates(client, "t1", " ada@example.com ");
  await addTeamMember(client, "t1", "u1");
  await setTeamManager(client, "t1", "u1", true);
  await removeTeamMember(client, "t1", "u&1");
}

describe("teams", () => {
  it("calls the account routes with escaped ids", async () => {
    const { calls, client } = recorder();

    await call(client);

    expect(calls).toEqual([
      ["get", "/account/team-members?organizationId=o+1&teamId=t%261"],
      ["get", "/account/team-candidates?teamId=t1"],
      ["get", "/account/team-candidates?teamId=t1&search=ada%40example.com"],
      ["post", "/account/team-member", { teamId: "t1", userId: "u1" }],
      ["put", "/account/team-manager", { teamId: "t1", userId: "u1", manager: true }],
      ["del", "/account/team-member?teamId=t1&userId=u%261"],
    ]);
  });

  it("names a refusal by its code, never by the API's message", () => {
    const messages = { TEAM_FORBIDDEN: "You cannot change this team." };

    expect(teamErrorMessage(messages, new ApiError("TEAM_FORBIDDEN", "raw", 403), "Failed")).toBe("You cannot change this team.");
    expect(teamErrorMessage(messages, new ApiError("INTERNAL", "raw", 500), "Failed")).toBe("Failed");
    expect(teamErrorMessage(messages, new TypeError("network"), "Failed")).toBe("Failed");
  });
});
