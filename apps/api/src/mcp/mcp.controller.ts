import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { IdentityIconsService } from "../identity-icons/identity-icons.service";
import type { KeyInvitationsService } from "../people/key-invitations.service";
import type { KeyTeamsService } from "../people/key-teams.service";
import type { SecretRequestsService } from "../secret-requests/secret-requests.service";
import type { SharesService } from "../shares/shares.service";
import type { PeopleService } from "../people/people.service";
import type { FleetCloudflareTools, FleetVmProviderTools } from "./connection-tools";
import type { FleetCredentialTools } from "./credential-tools";
import type { FleetHostKeyDeps } from "./host-key-tools";
import type { FleetConversationTools } from "./conversation-tools";
import { createPdmuxMcpServer } from "@pdmux/mcp";
import { AppException } from "@podosoft/podokit-contracts";

import type { AiProgramsService } from "../ai-programs/ai-programs.service";
import { AgentEnrollmentsService } from "../agents/agent-enrollments.service";
import { AgentExecService } from "../agents/agent-exec.service";
import { AgentUpdateService } from "../agents/agent-update.service";
import { GitService } from "../git/git.service";
import { HostServicesService } from "../hosts/host-services.service";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { HostsService } from "../hosts/hosts.service";
import { MetricsService } from "../metrics/metrics.service";
import {
  ApiFleetGateway,
  type FleetAccountTools,
  type FleetAdminTools,
  type FleetAiHostTools,
  type FleetSessionTools,
  type FleetTerminalTools,
  type FleetClaimTools,
  type FleetNoteTools,
  type FleetVmTools,
  type FleetWorkflowTools,
} from "./fleet-gateway";
import { ApiHostGateway } from "./host-gateway";
import type { FleetServerAdminTools } from "./server-admin-tools";
import { recordAudit } from "../common/audit-text";
import { clientAddressOf } from "../core/client-address";
import type { KeyPermissionsService, PermissionKey } from "../key-permissions/key-permissions.service";
import type { FleetHostSetupDeps } from "./host-setup-tools";
import type { FleetRepoFileDeps } from "./repo-file-tools";
import type { FleetPictureTools, ToolBudget } from "./record-tools";
import type { McpIdentity } from "./host-mcp-keys.service";
import { McpAuthService } from "./mcp-auth.service";
import { withPublicToolErrors } from "./tool-errors";
import { mcpEnabled } from "./mcp-enabled";
import type { McpUserIdentity } from "./user-mcp-keys.service";

export type McpEnabled = () => Promise<boolean>;

/** A fleet credential as the check of extra permissions knows it. ⚠ Only a personal API key has a tier there: a token holds none. */
function permissionKeyOf({ credential, keyId, keyName, userId, tier }: McpUserIdentity): PermissionKey {
  return { keyId, name: keyName, userId, tier: credential !== "api-key" ? null : tier === "operate" ? "write" : tier };
}

/** Set by the web routes from the origin the caller reached; see publicOrigin. */
export const CALLER_ORIGIN_HEADER = "x-pdmux-caller-origin";

/**
 * CALLER_ORIGIN_HEADER, which the web routes set from the URL the caller reached
 * (apps/web/src/lib/server/caller-origin.ts), or null when it is absent or not a
 * bare http(s) origin.
 */
export function callerOrigin(request: Request): URL | null {
  const value = request.headers.get(CALLER_ORIGIN_HEADER);
  if (!value) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin === value ? url : null;
  } catch {
    return null;
  }
}

/**
 * The origin a caller can actually reach, as the web server's proxy reports it.
 *
 * The install command this hands back is run on another machine, so it must
 * carry the PUBLIC origin — `host` alone would emit the container's own name
 * behind a reverse proxy, and the one-liner would fail on the target.
 */
export function publicOrigin(request: Request): string {
  const reported = callerOrigin(request);
  if (reported) return reported.origin;
  const url = new URL(request.url);
  return `${url.protocol}//${request.headers.get("host") ?? url.host}`;
}

/**
 * The endpoint a coding CLI on a host connects to.
 *
 * ⚠ STATELESS ON PURPOSE. A server and a transport are built per request and
 * closed when the response closes (`sessionIdGenerator: undefined`), so there is
 * no session store to grow, to expire, or to make routing sticky. The cost is
 * rebuilding a tool list per call; the benefit is that a restart loses nothing
 * and a second replica needs no coordination.
 *
 * ⚠ THE ORDER OF THE CHECKS IS THE CONTRACT, not a style choice. `Origin` is
 * validated BEFORE the credential is read: a browser on another site can be made
 * to POST here (DNS rebinding against a private address is the case that matters
 * for a self-hosted install), and reading the key first would make the response
 * time depend on whether the key was real.
 *
 * `mcp.controller.spec.ts` holds that order, and the assertion that does the work
 * is the negative one — a refused request must leave `keys.authenticate` UNCALLED.
 * Reordering this method still answers 403, so a status-code test would not notice.
 *
 * ⚠ That spec needs `@pdmux/mcp` mapped to `testing/pdmux-mcp.stub.ts` in this
 * package's jest config. The package is ESM and these tests run in jest's CommonJS
 * runtime, which is what kept this file untested for as long as it was.
 */
export class McpController {
  constructor(
    private readonly auth: McpAuthService,
    private readonly hosts: HostsService,
    private readonly fleetSettings: FleetSettingsService,
    private readonly hostServices: HostServicesService,
    private readonly metrics: MetricsService,
    private readonly git: GitService,
    private readonly enrollments: AgentEnrollmentsService,
    private readonly exec: AgentExecService,
    private readonly updates: AgentUpdateService,
    private readonly enabled: McpEnabled = mcpEnabled,
  ) {}

  private vmTools: FleetVmTools | null = null;

  /** Called once by the VM module at startup: it loads after this one, on servers only. */
  setVmTools(tools: FleetVmTools): void {
    this.vmTools = tools;
  }

  private hostSetup: FleetHostSetupDeps | null = null;

  /** The repository folders, public hostnames and collection, for the host_* tools. Set once by the composition root. */
  setHostSetupTools(tools: FleetHostSetupDeps): void {
    this.hostSetup = tools;
  }

  private fileTools: FleetRepoFileDeps | null = null;

  /** The host's files and whether its agent is connected, for the repository and file tools. Set once by the composition root. */
  setFileTools(tools: FleetRepoFileDeps): void {
    this.fileTools = tools;
  }

  private workflowTools: FleetWorkflowTools | null = null;

  /** Called once by the workflow module at startup: it loads after this one, and not everywhere. */
  setWorkflowTools(tools: FleetWorkflowTools): void {
    this.workflowTools = tools;
  }

  private sessionTools: FleetSessionTools | null = null;

  private programs: Pick<AiProgramsService, "catalog"> | null = null;

  /** The session dispatch service, for the session_* tools, and the AI programs a start may name. Set once by the composition root. */
  setSessionTools(tools: FleetSessionTools, programs: Pick<AiProgramsService, "catalog">): void {
    this.sessionTools = tools;
    this.programs = programs;
  }

  private terminalTools: FleetTerminalTools | null = null;

  /** The headless terminal, for session_create and session_send_keys. Set once by the composition root. */
  setTerminalTools(tools: FleetTerminalTools): void {
    this.terminalTools = tools;
  }

  private claimTools: FleetClaimTools | null = null;

  /** The work claims service, for the claim tools. Set once by the composition root. */
  setClaimTools(tools: FleetClaimTools): void {
    this.claimTools = tools;
  }

  private conversationTools: FleetConversationTools | null = null;
  private shareTools: SharesService | null = null;
  private teamTools: KeyTeamsService | null = null;
  private invitationTools: KeyInvitationsService | null = null;

  /** The conversations and what types into them, for the conversation_* tools. Set once by their routes. */
  setConversationTools(tools: FleetConversationTools): void {
    this.conversationTools = tools;
  }

  /** The team shares, for the share_* tools. Set once by their routes. */
  setShareTools(shares: SharesService): void {
    this.shareTools = shares;
  }

  private people: PeopleService | null = null;

  /** What a key may do about people, for user_approve. Set once by its routes; none in the desktop app. */
  setPeople(people: PeopleService | null): void {
    this.people = people;
  }

  /** The teams of a key's organization and the invitations to it, for organizations_list, organization_invite and the team_* tools. Set once by their routes. */
  setTeamTools(teams: KeyTeamsService, invitations: KeyInvitationsService | null): void {
    this.teamTools = teams;
    this.invitationTools = invitations;
  }

  private secretRequestTools: SecretRequestsService | null = null;

  /** Asking a person for a secret value, for the secret_request tools. Set once by its routes; none in the desktop app. */
  setSecretRequestTools(requests: SecretRequestsService): void {
    this.secretRequestTools = requests;
  }

  private pictureTools: FleetPictureTools | null = null;
  private budget: ((asked: Request) => ToolBudget) | undefined;

  /** The pictures put into sessions, and the rate limits tools share with their routes. Set once by the composition root. */
  setPictureTools(pictures: FleetPictureTools, budget?: (asked: Request) => ToolBudget): void {
    this.pictureTools = pictures;
    this.budget = budget;
  }

  private noteTools: FleetNoteTools | null = null;

  /** The session notes service, for the note tools. Set once by the composition root. */
  setNoteTools(tools: FleetNoteTools): void {
    this.noteTools = tools;
  }

  private keyPermissions: Pick<KeyPermissionsService, "held" | "require"> | null = null;

  /** What an administrator allowed single API keys, for pdmux_whoami and the tools that ask for one. Set once by the composition root. */
  setKeyPermissions(permissions: Pick<KeyPermissionsService, "held" | "require">): void {
    this.keyPermissions = permissions;
  }

  /** The extra permissions of this credential. Only a personal API key can have any. */
  private async extraPermissions(identity: McpUserIdentity): Promise<{ name: string; expiresAt: string }[]> {
    const held = (await this.keyPermissions?.held(permissionKeyOf(identity))) ?? [];
    return held.map(({ name, expiresAt }) => ({ name, expiresAt: expiresAt.toISOString() }));
  }

  private aiHostTools: FleetAiHostTools | null = null;

  /** The AI CLIs of hosts, for the tools an extra permission opens. Set once by the composition root; none in the desktop app. */
  setAiHostTools(tools: FleetAiHostTools | null): void {
    this.aiHostTools = tools;
  }

  private credentialTools: FleetCredentialTools | null = null;

  /** The stored host credentials, for the credential_* tools. Set once by the composition root; none in the desktop app. */
  setCredentialTools(tools: FleetCredentialTools | null): void {
    this.credentialTools = tools;
  }

  private hostKeyTools: FleetHostKeyDeps | null = null;

  /** The tokens and MCP keys of hosts, for the host_token* and host_mcp_key* tools. Set once by the composition root. */
  setHostKeyTools(tools: FleetHostKeyDeps): void {
    this.hostKeyTools = tools;
  }

  private connectionTools: FleetCloudflareTools | null = null;

  /** The Cloudflare connection, for the cloudflare_* tools. Set once by the composition root. */
  setConnectionTools(cloudflare: FleetCloudflareTools): void {
    this.connectionTools = cloudflare;
  }

  private vmProviderTools: FleetVmProviderTools | null = null;

  /** The VM provider connections, for the vm_provider_* tools. Set once by the VM module. */
  setVmProviderTools(tools: FleetVmProviderTools): void {
    this.vmProviderTools = tools;
  }

  private adminTools: FleetAdminTools | null = null;

  /** Connections, switches and notifications, for the admin settings tools. Set once by the composition root. */
  setAdminTools(tools: FleetAdminTools): void {
    this.adminTools = tools;
  }

  private serverAdminTools: FleetServerAdminTools | null = null;

  /** Users, sessions, records and server settings, for the server administration tools. */
  setServerAdminTools(tools: FleetServerAdminTools | null): void {
    this.serverAdminTools = tools;
  }

  private identityIcons: IdentityIconsService | null = null;

  /** The replaced icons, for the identity_icon* tools. */
  setIdentityIcons(icons: IdentityIconsService): void {
    this.identityIcons = icons;
  }

  private accountTools: FleetAccountTools | null = null;

  /** Screen settings, language and notices, for the person's own tools. Set once by the composition root. */
  setAccountTools(tools: FleetAccountTools): void {
    this.accountTools = tools;
  }

  async handle(request: Request): Promise<Response> {
    this.assertOrigin(request);

    // ⚠ THE INSTALLATION'S KILL SWITCH SITS HERE, ABOVE THE CREDENTIAL, because it
    // does not depend on one: a disabled endpoint must answer every caller the same
    // way. Putting it below would make "is MCP on" leak through response timing in
    // the same way reading the key first would.
    //
    // ⚠ 404, NOT 401 OR 403. A 401 with `www-authenticate` tells a client to present
    // a key, so it retries for ever and the operator reads "bad key" for something
    // that is not a key problem; 403 says "your credential is insufficient", which is
    // also false and invites retrying with a better one. `feature-gate.ts` answers a
    // disabled feature with 404 for the same reason.
    if (!(await this.enabled())) {
      return Response.json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "MCP is disabled on this pdmux server" },
        id: null,
      }, { status: 404 });
    }

    const presented = McpController.bearer(request);
    const caller = presented ? await this.auth.authenticate(presented) : null;
    if (!caller) {
      return Response.json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Invalid or missing pdmux MCP key" },
        id: null,
      }, {
        status: 401,
        headers: { "www-authenticate": 'Bearer realm="pdmux-mcp"' },
      });
    }

    if (request.method !== "POST") {
      // Stateless Streamable HTTP has no stream to resume and no session to
      // delete, so GET and DELETE have nothing to do. Saying so beats a silent 404.
      return Response.json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Stateless MCP accepts POST requests only" },
        id: null,
      }, { status: 405, headers: { allow: "POST" } });
    }

    // ⚠ THE PER-SCOPE SWITCH NEEDS THE CREDENTIAL, so it cannot move above it — the
    // scope comes from the token. Here, and only here, it is safe to be specific:
    // this caller has already PROVED a valid credential, so naming the reason costs
    // nothing. The blanket "tell nobody anything" rule is about credentials that did
    // not resolve.
    if (caller.kind === "user") {
      const allowed = (await this.fleetSettings.resolve(caller.identity.organizationId)).mcpUserTokens;
      if (!allowed) {
        return Response.json({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Fleet-wide MCP tokens are disabled for this fleet" },
          id: null,
        }, { status: 403 });
      }
    }

    // ⚠ THIS LOOKUP USED TO BE UNCONDITIONAL, purely to get `hostLabel`. A fleet
    // token has no single host, so it must stay inside this branch — running it for
    // one would 404 on a `hostId` that does not exist.
    const shared = {
      hosts: this.hosts,
      hostServices: this.hostServices,
      metrics: this.metrics,
      git: this.git,
      enrollments: this.enrollments,
      exec: this.exec,
      origin: publicOrigin(request),
    };

    let server;
    if (caller.kind === "host") {
      const identity = caller.identity;
      const host = await this.hosts.get(identity.organizationId, identity.hostId);
      server = createPdmuxMcpServer({
        mode: "host",
        gateway: withPublicToolErrors(
          new ApiHostGateway(identity, {
            ...shared,
            audit: (entry) => this.recordHostToolAudit(request, identity, host.label, entry),
          }),
        ),
        hostLabel: host.label,
        canRun: identity.scopes.includes("write"),
      });
    } else {
      const identity = caller.identity;
      const permissions = this.keyPermissions;
      server = createPdmuxMcpServer({
        mode: "fleet",
        gateway: withPublicToolErrors(
          new ApiFleetGateway(identity, {
            ...shared,
            updates: this.updates,
            clientAddress: clientAddressOf(request.headers) ?? null,
            scopeLabel: identity.organizationId.startsWith("personal:") ? "your machines" : identity.organizationId,
            audit: (entry) => this.recordToolAudit(request, identity, entry),
            vm: this.vmTools,
            setup: this.hostSetup,
            files: this.fileTools,
            sessions: this.sessionTools,
            programs: this.programs,
            workflows: this.workflowTools,
            admin: this.adminTools,
            serverAdmin: this.serverAdminTools,
            identityIcons: this.identityIcons,
            terminal: this.terminalTools,
            claims: this.claimTools,
            notes: this.noteTools,
            conversations: this.conversationTools,
            pictures: this.pictureTools,
            budget: this.budget?.(request),
            shares: this.shareTools,
            people: this.people,
            teams: this.teamTools,
            secretRequests: this.secretRequestTools,
            invitations: this.invitationTools,
            aiHosts: this.aiHostTools,
            credentials: this.credentialTools,
            hostKeys: this.hostKeyTools,
            cloudflareConnection: this.connectionTools,
            vmProviders: this.vmProviderTools,
            holds: async (permission) => (await this.extraPermissions(identity).catch(() => [])).some(({ name }) => name === permission),
            ...(permissions ? { allowed: (permission, refusal) => permissions.require(permissionKeyOf(identity), permission, refusal) } : {}),
            account: this.accountTools,
          }),
        ),
        scopeLabel: identity.organizationId.startsWith("personal:") ? "your machines" : identity.organizationId,
        origin: publicOrigin(request),
        // ⚠ EFFECTIVE, never the stored tier — a demoted owner's token weakens here.
        tier: identity.effectiveTier,
        canApprove: identity.canApprove,
        extraPermissions: () => this.extraPermissions(identity),
      });
    }
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    return transport.handleRequest(request);
  }

  /**
   * One audit entry per MUTATING tool call.
   *
   * Generic HTTP audit hooks cannot identify the MCP tool because every call arrives
   * at the same `/mcp` transport endpoint. The bearer credential also has no browser
   * session, so tool-aware actor and target data is recorded here instead.
   *
   * ⚠ READS ARE NOT AUDITED, deliberately. A model polling `host_detail` every two
   * seconds while an install finishes would bury the mutations this table exists to
   * record. `lastUsedAt` on the token already answers "was this credential used".
   *
   * ⚠ THE DRY-RUN BRANCH IS AUDITED TOO. "Somebody's agent tried to delete a host"
   * is precisely the line an operator wants and the one it is most tempting to skip.
   */
  /**
   * The host-mode half of the same trail.
   *
   * ⚠ `actorId` IS NULL AND THAT IS HONEST. A host key belongs to a machine's
   * connection, not to a person — nobody signed in — so the entry names the KEY
   * instead. An invented actor would be worse than an absent one.
   */
  private recordHostToolAudit(
    request: Request,
    identity: McpIdentity,
    hostLabel: string,
    entry: { tool: string; metadata?: Record<string, unknown> },
  ): void {
    void recordAudit({
      action: `mcp.tool.${entry.tool}`,
      actorId: null,
      targetType: "host",
      targetId: identity.hostId,
      targetLabel: hostLabel,
      ip: clientAddressOf(request.headers) ?? null,
      metadata: { via: "mcp", mode: "host", keyId: identity.keyId, scopes: identity.scopes, ...entry.metadata },
    });
  }

  private recordToolAudit(
    request: Request,
    identity: McpUserIdentity,
    entry: { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> },
  ): void {
    void recordAudit({
      action: `mcp.tool.${entry.tool}`,
      actorId: identity.userId,
      targetType: entry.target?.type ?? null,
      targetId: entry.target?.id ?? null,
      targetLabel: entry.target?.label ?? null,
      ip: clientAddressOf(request.headers) ?? null,
      metadata: {
        via: "mcp",
        tokenId: identity.keyId,
        credential: identity.credential,
        keyName: identity.keyName,
        tier: identity.tier,
        effectiveTier: identity.effectiveTier,
        ...entry.metadata,
      },
    });
  }

  /**
   * A cross-origin browser must not reach this, and the check runs before any
   * credential is touched.
   *
   * No `Origin` at all is a non-browser client (a CLI, curl), which is the normal
   * case here — it is the presence of a MISMATCHED one that is the attack.
   */
  private assertOrigin(request: Request): void {
    const origin = request.headers.get("origin");
    if (!origin) return;
    const expected = callerOrigin(request)?.host ?? request.headers.get("host");
    try {
      if (!expected || new URL(origin).host !== expected) {
        throw new AppException("MCP_ORIGIN_NOT_ALLOWED", "MCP origin is not allowed", 403);
      }
    } catch (error) {
      if (error instanceof AppException) throw error;
      // An unparseable Origin is not a same-origin request.
      throw new AppException("MCP_ORIGIN_NOT_ALLOWED", "MCP origin is not allowed", 403);
    }
  }

  private static bearer(request: Request): string | null {
    const header = request.headers.get("authorization");
    if (!header?.startsWith("Bearer ")) return null;
    const value = header.slice("Bearer ".length).trim();
    return value.length > 0 ? value : null;
  }
}
