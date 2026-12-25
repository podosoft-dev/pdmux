import type { PdmuxSecretRequestGateway, SecretRequestInput } from "@pdmux/mcp";

import { AppException } from "../common/app-exception";
import { permissionAudit } from "../key-permissions/key-permissions.service";
import type { AskingKey, SecretRequestsService } from "../secret-requests/secret-requests.service";
import type { TeamToolDeps } from "./team-tools";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/** `secret_request` and `secret_request_status`. ⚠ A value has no way in or out here: the person enters it on the page the link opens. */
export class ApiSecretRequestTools implements PdmuxSecretRequestGateway {
  constructor(
    private readonly identity: McpUserIdentity,
    private readonly deps: { requests: SecretRequestsService | null; origin: string; audit: TeamToolDeps["audit"] },
  ) {}

  private asking(): { requests: SecretRequestsService; key: AskingKey } {
    const { requests } = this.deps;
    if (!requests) throw new AppException("SECRET_REQUESTS_UNAVAILABLE", "The desktop app has no secret requests: the person enters the value in the settings", 404);
    const { credential, keyId, keyName, userId, organizationId } = this.identity;
    return { requests, key: { credential, keyId, keyName, userId, organizationId } };
  }

  private urlOf(id: string): string {
    return `${this.deps.origin}/secret-requests/${id}`;
  }

  async request({ kind, target, settings }: SecretRequestInput): Promise<unknown> {
    const { requests, key } = this.asking();
    const made = await requests.ask(key, { kind, ...(target === undefined ? {} : { target }), settings });
    const url = this.urlOf(made.id);
    this.deps.audit({
      tool: "secret_request",
      target: { type: made.target.type, ...(made.target.id ? { id: made.target.id } : {}), label: made.target.name },
      metadata: { requestId: made.id, kind: made.kind, ...made.settings, address: made.address, ...(made.used ? permissionAudit(made.used) : {}) },
    });
    return {
      id: made.id, state: "waiting", url, target: made.target, address: made.address, addressCheck: made.addressCheck, replaces: made.replaces,
      settings: made.settings, expiresAt: made.expiresAt.toISOString(),
      next: `Give the person this link and say what ${made.kind === "workflow-webhook" ? "the button on it does and where the new address belongs" : "to enter"}. Only the person of this key can open it, signed in. Tell them to check that the link starts with the address they use for pdmux (${this.deps.origin}); if it does not, they enter the value in the settings instead. Never ask for the value here. secret_request_status says when it is stored.`,
    };
  }

  async status(id: string): Promise<unknown> {
    const { requests, key } = this.asking();
    const status = await requests.status(key, id);
    return { ...status, ...(status.state === "waiting" ? { url: this.urlOf(status.id) } : {}) };
  }
}
