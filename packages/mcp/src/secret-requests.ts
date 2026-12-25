import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { ToolShapes } from "./host-setup.js";

/**
 * Asking a person for a secret value, for a fleet token of the admin tier (docs/MCP.md §12).
 *
 * ⚠ NO TOOL TAKES A VALUE AND NONE ANSWERS ONE; a host credential can still be read on its hosts by whoever runs commands there. The person enters it on a page of pdmux; the AI learns that it was stored.
 */

/** What can be asked for, and what `target` and `settings` are for it. A further kind is one more line; the tool's arguments stay. */
export const SECRET_REQUEST_ASKS = {
  "http-connection-header":
    'one header of an HTTP connection. target is the connection\'s name (http_connections_list); settings is { header, format }: header its name, such as "Authorization"; format "bearer" when the person pastes a token and the server writes Bearer in front, or "raw" when they paste the whole value (Jira Cloud: Basic and base64 of email:api-token). At api.github.com and Jira Cloud only Authorization can be asked for (SECRET_HEADER_REFUSED). For the Authorization of a github connection format may be left out: bearer.',
  "notification-target":
    "the secrets of a notification target; the key's person must be a server administrator (ADMIN_REQUIRED). target is its name. To make a new one, settings is { channel, settings?, enabled?, secrets? }: channel and its settings that are not secret as notify_targets_list has them. It is made when the person enters the value and is nowhere before. To replace the secrets of one that is there, leave channel out: settings is { secrets? }. secrets lists the secret settings to ask for, by default those the channel requires. For slack, discord, teams and webhook the address is itself a secret: address is null, and the page names the channel instead.",
  "vm-provider":
    "the API token secret of a VM provider. target is its name. To make a new one, settings has baseUrl (https) and tokenId (user@realm!token), and may have caCertificate (PEM, one certificate), defaultNode, defaultTemplateNode with defaultTemplateVmid, defaultStorage, defaultPool, vmidMin, vmidMax, defaultCores, defaultMemoryMb, defaultDiskGb, fullClone, sleepRequiresTag, backupBeforeSleep and enrollUrl. It is made when the person enters the value, which is tried at baseUrl first, and is nowhere before. To replace the secret of one that is there, leave settings empty. Before machines of a new one receive host credentials, an administrator opens and saves it in the settings.",
  "cloudflare-token":
    "the organization's Cloudflare connection. No target and no settings: the person enters the token and picks the domain and the Access policy on the page. Refused with CLOUDFLARE_IN_USE while a service is exposed over the present one.",
  "host-credential":
    'the value of a credential that pdmux hands to hosts. target is its name. For one that is there (credentials_list) no settings: only its value is replaced. For a new one settings is { credential: { kind, target, targets, replaceExisting? } }: kind env, file or login; target the variable, the path below the home folder, or codex-api-key, codex-access-token or gh-token; targets a list of { tag } or { hostId }. It is made when the value comes. Needs the extra permission hosts:credentials, also until the value is stored. Whoever can run commands on such a host can read the value there, you too when you can. The request ends when a host that was not among them then would receive it (address-changed).',
  "workflow-webhook":
    "a new address, and signing secret, for the webhook that starts a workflow. target is the workflow's id; no settings. The person enters nothing: they press a button on the page, which alone then shows them the address, once. Until then the old address works; from then on only the new one does, so say that they have to give it to the sender. You hear stored and never the address.",
} as const;

/** Why some secrets are no kind. The same words wherever another kind is refused. */
export const SECRETS_NOT_ASKED_FOR =
  "The secrets of sign-in providers (OAuth) and of the mail server (SMTP) cannot be asked for: they decide who gets into every account, by signing in or by password reset mail. A server administrator enters them on the admin Settings page.";

export type SecretRequestAsk = keyof typeof SECRET_REQUEST_ASKS;

export interface SecretRequestInput {
  kind: SecretRequestAsk;
  target?: string;
  settings: Record<string, unknown>;
}

export interface PdmuxSecretRequestGateway {
  request(input: SecretRequestInput): Promise<unknown>;
  status(id: string): Promise<unknown>;
}

export const SECRET_REQUEST_READ_TOOLS = ["secret_request_status"] as const;
export const SECRET_REQUEST_ADMIN_TOOLS = ["secret_request"] as const;

const KINDS = Object.keys(SECRET_REQUEST_ASKS) as [SecretRequestAsk, ...SecretRequestAsk[]];

export function registerSecretRequestTools(server: McpServer, gateway: () => PdmuxSecretRequestGateway, admin: boolean, { call }: ToolShapes): void {
  server.registerTool(
    "secret_request_status",
    {
      description:
        "How a secret_request stands: waiting; stored (the person entered the value and it is in use, or for workflow-webhook made the new address); expired (nobody did in time); replaced (the same place was asked for again); address-changed (the address is not the one that was asked for); target-gone (what it was for was deleted, or can no longer be made as asked); key-unusable (the key that asked was revoked, ran out, is no administrator's any more or lost the extra permission the kind needs). Every state but waiting is final: ask again if the value is still needed. Never the value, nor anything about it. Only requests of this key's own person in this organization; any other is SECRET_REQUEST_NOT_FOUND, and so is a host-credential that another key asked for, without hosts:credentials. Read-only.",
      inputSchema: { id: z.string().min(1).max(64).describe("From secret_request") },
    },
    ({ id }) => call(() => gateway().status(id)),
  );
  if (!admin) return;
  server.registerTool(
    "secret_request",
    {
      description: `Ask the person of this key to enter a secret value on a page of pdmux. No tool answers the value: you get a link to give them, valid for 15 minutes and for one value. ⚠ Never ask for a secret in the conversation, and never put one into these arguments. The page shows where the value goes, in full, and what it replaces. Kinds: ${KINDS.map((kind) => `${kind}, ${SECRET_REQUEST_ASKS[kind]}`).join(" ")} Asking again for the same place ends the request that waits there (replaced), also one of another administrator. 5 requests of a key wait at a time and 100 are made in 7 days (SECRET_REQUEST_LIMIT, details.again). The value goes only to the address it was asked for: when that changes first, the request ends (address-changed). ${SECRETS_NOT_ASKED_FOR} Without a page, for example when the person cannot sign in, they enter it in the settings.`,
      // ⚠ STRICT, and `settings` too in the server: a value sent along is refused, not left out without a word.
      inputSchema: z.strictObject({
        kind: z.enum(KINDS, { error: `kind is one of ${KINDS.join(", ")}. ${SECRETS_NOT_ASKED_FOR}` }),
        target: z.string().min(1).max(200).optional().describe("The name of what the value is for; see the kind"),
        settings: z.record(z.string(), z.unknown()).default({}).describe("What else the kind needs; see the kind. Never a secret"),
      }),
    },
    ({ target, ...input }) => call(() => gateway().request({ ...input, ...(target === undefined ? {} : { target }) })),
  );
}
