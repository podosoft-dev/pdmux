import { describe, expect, it, mock } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import { QueryFailedError } from "typeorm";
import type { AgentEnrollmentsService } from "../agents/agent-enrollments.service";
import type { AgentExecService } from "../agents/agent-exec.service";
import type { AgentUpdateService } from "../agents/agent-update.service";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import type { GitService } from "../git/git.service";
import type { HostsService } from "../hosts/hosts.service";
import type { HostServicesService } from "../hosts/host-services.service";
import type { MetricsService } from "../metrics/metrics.service";
import type { FleetWorkflowTools } from "./fleet-gateway";
import type { McpAuthService } from "./mcp-auth.service";
import { McpController, publicOrigin } from "./mcp.controller";

function controller(
  enabled: boolean,
  authenticate = mock(async (_key: string): Promise<never> => null as never),
): McpController {
  return new McpController(
    { authenticate } as unknown as McpAuthService,
    {} as HostsService,
    {} as FleetSettingsService,
    {} as HostServicesService,
    {} as MetricsService,
    {} as GitService,
    {} as AgentEnrollmentsService,
    {} as AgentExecService,
    {} as AgentUpdateService,
    async () => enabled,
  );
}

describe("MCP request boundary", () => {
  it("[TC-PDMCP-060] rejects a cross-origin browser before reading its credential", async () => {
    const authenticate = mock(async (_key: string): Promise<never> => null as never);
    const request = new Request("https://pdmux.example.com/mcp", {
      method: "POST",
      headers: {
        origin: "https://other.example.com",
        authorization: "Bearer secret",
      },
    });

    await expect(controller(true, authenticate).handle(request)).rejects.toMatchObject({
      code: "MCP_ORIGIN_NOT_ALLOWED",
      statusCode: 403,
    } satisfies Partial<AppException>);
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("returns 404 for every credential while the server policy is disabled", async () => {
    const authenticate = mock(async (_key: string): Promise<never> => null as never);
    const response = await controller(false, authenticate).handle(new Request("https://pdmux.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer secret" },
    }));

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: -32000 } });
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("[TC-PDMCP-060] requests a bearer credential when the server policy is enabled", async () => {
    const authenticate = mock(async (_key: string): Promise<never> => null as never);
    const response = await controller(true, authenticate).handle(
      new Request("https://pdmux.example.com/mcp", { method: "POST" }),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe('Bearer realm="pdmux-mcp"');
    expect(authenticate).not.toHaveBeenCalled();
  });

  it("[TC-PDMCP-060] rejects non-POST stateless requests after authenticating the caller", async () => {
    const authenticate = mock(async () => ({
      kind: "host" as const,
      identity: {
        keyId: "key-1",
        hostId: "11111111-1111-4111-8111-111111111111",
        organizationId: "org-1",
        scopes: ["read" as const],
      },
    }));
    const response = await controller(true, authenticate as never).handle(new Request("https://pdmux.example.com/mcp", {
      method: "GET",
      headers: { authorization: "Bearer secret" },
    }));

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
    expect(authenticate).toHaveBeenCalledWith("secret");
  });
});

describe("[TC-PDMCP-062] the origin the caller reached", () => {
  const proxied = (headers: Record<string, string>): Request =>
    new Request("http://api:5002/mcp", { method: "POST", headers: { host: "api:5002", ...headers } });

  it("comes from the web routes' header, not from forwarding headers a caller can send", () => {
    expect(publicOrigin(proxied({ "x-pdmux-caller-origin": "https://dash.example.com" }))).toBe("https://dash.example.com");
    expect(publicOrigin(proxied({ "x-forwarded-host": "evil.example.com", "x-forwarded-proto": "https" })))
      .toBe("http://api:5002");
    // Only a bare http(s) origin counts.
    for (const value of ["https://dash.example.com/path", "javascript:alert(1)", "dash.example.com"]) {
      expect(publicOrigin(proxied({ "x-pdmux-caller-origin": value }))).toBe("http://api:5002");
    }
  });

  it("[TC-PDMCP-060] is what a browser's Origin must match", async () => {
    const authenticate = mock(async (_key: string): Promise<never> => null as never);
    const same = await controller(false, authenticate).handle(proxied({
      origin: "https://dash.example.com",
      "x-pdmux-caller-origin": "https://dash.example.com",
    }));
    expect(same.status).toBe(404);

    await expect(controller(true, authenticate).handle(proxied({
      origin: "https://evil.example.com",
      "x-forwarded-host": "evil.example.com",
      authorization: "Bearer secret",
    }))).rejects.toMatchObject({ code: "MCP_ORIGIN_NOT_ALLOWED", statusCode: 403 } satisfies Partial<AppException>);
    expect(authenticate).not.toHaveBeenCalled();
  });
});

describe("[TC-PDMCP-085] a tool's database failure", () => {
  // The same id the REST route answers 400 for (`/api/workflows/runs/d01cf6db`).
  const malformed = new QueryFailedError(
    'SELECT "WorkflowRun"."id" FROM "workflow_runs" "WorkflowRun" WHERE "WorkflowRun"."id" = $1',
    ["d01cf6db"],
    Object.assign(new Error('invalid input syntax for type uuid: "d01cf6db"'), { code: "22P02" }),
  );

  async function callRunGet(getRun: () => Promise<unknown>): Promise<{ isError?: boolean; text: string }> {
    const authenticate = mock(async () => ({
      kind: "user" as const,
      identity: {
        keyId: "key-1",
        userId: "user-1",
        organizationId: "org-1",
        tier: "read" as const,
        effectiveTier: "read" as const,
        keyName: "review",
        canApprove: false,
        credential: "api-key" as const,
      },
    }));
    const subject = new McpController(
      { authenticate } as unknown as McpAuthService,
      {} as HostsService,
      { resolve: async () => ({ mcpUserTokens: true }) } as unknown as FleetSettingsService,
      {} as HostServicesService,
      {} as MetricsService,
      {} as GitService,
      {} as AgentEnrollmentsService,
      {} as AgentExecService,
      {} as AgentUpdateService,
      async () => true,
    );
    subject.setWorkflowTools({ service: { getRun } } as unknown as FleetWorkflowTools);
    const response = await subject.handle(new Request("https://pdmux.example.com/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer secret",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "workflow_run_get", arguments: { runId: "d01cf6db" } },
      }),
    }));
    const body = await response.text();
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    const message = JSON.parse(data ? data.slice("data: ".length) : body) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    return { isError: message.result.isError, text: message.result.content.map((part) => part.text).join("\n") };
  }

  it("answers a malformed id as the REST route does, without the database's words", async () => {
    const result = await callRunGet(async () => {
      throw malformed;
    });

    expect(result).toEqual({ isError: true, text: "VALIDATION_ERROR: Invalid input value" });
  });

  it("answers any other database error as an internal error without its message", async () => {
    const result = await callRunGet(async () => {
      throw new QueryFailedError(
        "INSERT INTO workflow_runs",
        [],
        Object.assign(new Error('duplicate key value violates unique constraint "PK_workflow_runs"'), { code: "23505" }),
      );
    });

    expect(result).toEqual({ isError: true, text: "INTERNAL_ERROR: Internal server error" });
  });

  it("keeps an application error's code and message", async () => {
    const result = await callRunGet(async () => {
      throw new AppException("RUN_NOT_FOUND", "Run not found", 404);
    });

    expect(result).toEqual({ isError: true, text: "RUN_NOT_FOUND: Run not found" });
  });
});
