/** What the API answers, in the shapes of docs/CONTRACTS.md C12 (`@pdmux/core`) and the standard error envelope. */
import type { HostCredentialPreviewHost, NewWebhook, SecretRequestChoices, SecretRequestState, SecretRequestStored, SecretRequestView } from "@pdmux/core";

export const ID = "7f6a1c52-0b6e-4c53-9d2a-2a1f3f0f9a11";
export const LONG_ADDRESS = "https://jira-gateway.build.internal.example.com:8443/atlassian/tenants/platform-engineering/ex/jira/0f3c8e2a-7d41-4b8e-9a57-1c2d3e4f5a6b/rest/api";

export const LONG_HOST = "https://api.github.com.a-very-long-subdomain-that-goes-on-and-on-to-push-the-end-away.sign-in-accounts-verification.example.net/api/v3";

/** Stands for what the page shows. */
export const DIGEST = "0a1b2c3d".repeat(8);

export function view(over: Partial<SecretRequestView> = {}): SecretRequestView {
  return {
    id: ID,
    kind: "http-connection-header",
    state: "waiting",
    address: "https://api.github.com",
    addressCheck: "official",
    target: { type: "http-connection", id: "c1", name: "github-build" },
    replaces: false,
    fields: [{ name: "value", maxLength: 4096 }],
    detail: { kind: "http-connection-header", header: "Authorization", format: "bearer", connection: { kind: "github", deployment: null, methods: ["GET", "POST"], internal: false } },
    digest: DIGEST,
    requestedBy: { keyName: "release-bot" },
    // A personal scope, as on a server with one person.
    organization: null,
    createdAt: "2026-12-25T10:00:00.000Z",
    expiresAt: "2026-12-25T10:15:00.000Z",
    endedAt: null,
    ...over,
  };
}

export function unofficial(over: Partial<SecretRequestView> = {}): SecretRequestView {
  return view({ address: "https://api.github.example.net", addressCheck: "not-official", ...over });
}

export function ended(state: Exclude<SecretRequestState, "waiting">, over: Partial<SecretRequestView> = {}): SecretRequestView {
  return view({ state, endedAt: state === "stored" || state === "replaced" ? "2026-12-25T10:04:00.000Z" : null, ...over });
}

export const stored = (replaced = false): SecretRequestStored => ({ id: ID, state: "stored", replaced, storedAt: "2026-12-25T10:04:00.000Z" });

const MESSAGES: Record<string, string> = { SECRET_REQUEST_CLOSED: "This request takes no value any more; the AI has to ask again" };

export function refusal(status: number, code: string, details?: Record<string, unknown>): { status: number; body: string } {
  const error = { code, message: MESSAGES[code] ?? "Request failed", statusCode: status, path: `/secret-requests/${ID}/value`, timestamp: "2026-12-25T10:05:00.000Z", ...(details ? { details } : {}) };
  return { status, body: JSON.stringify({ success: false, error }) };
}

const item = (over: Partial<SecretRequestView>): SecretRequestView => view({ address: null, addressCheck: "unknown", ...over });

/** A new Telegram target: the address is the service's, and one setting that is not secret decides who receives. */
export const telegram = (over: Partial<SecretRequestView> = {}): SecretRequestView =>
  item({
    kind: "notification-target",
    address: "https://api.telegram.org",
    addressCheck: "official",
    target: { type: "notification-target", id: null, name: "ops-alerts" },
    fields: [{ name: "botToken", maxLength: 128 }],
    detail: { kind: "notification-target", action: "create", channel: "telegram", addressHidden: null, target: { enabled: true, settings: { chatId: "-1001234567890" } } },
    ...over,
  });

export const slack = (over: Partial<SecretRequestView> = {}): SecretRequestView =>
  item({
    kind: "notification-target",
    target: { type: "notification-target", id: null, name: "team-chat" },
    fields: [{ name: "webhookUrl", maxLength: 512 }],
    detail: { kind: "notification-target", action: "create", channel: "slack", addressHidden: "entered", target: { enabled: true, settings: {} } },
    ...over,
  });

export const vmProvider = (over: Partial<SecretRequestView> = {}, confirmed = false): SecretRequestView =>
  item({
    kind: "vm-provider",
    address: "https://pve.example.com:8006",
    target: { type: "vm-provider", id: null, name: "lab" },
    fields: [{ name: "tokenSecret", maxLength: 512 }],
    detail: {
      kind: "vm-provider",
      action: "create",
      confirmed,
      provider: {
        platform: "proxmox",
        tokenId: "pdmux@pve!build",
        caFingerprint: null,
        enrollUrl: null,
        defaults: { node: null, template: { node: "pve1", vmid: 9000 }, storage: null, pool: null, vmidMin: 100, vmidMax: 999, cores: 2, memoryMb: 4096, diskGb: null, fullClone: false },
        sleepRequiresTag: null,
        backupBeforeSleep: null,
      },
    },
    ...over,
  });

export const cloudflare = (over: Partial<SecretRequestView> = {}): SecretRequestView =>
  item({
    kind: "cloudflare-token",
    address: "https://api.cloudflare.com/client/v4",
    addressCheck: "official",
    target: { type: "integration", id: null, name: "cloudflare" },
    fields: [{ name: "apiToken", maxLength: 4096 }, { name: "zoneId", maxLength: 128 }, { name: "baseDomain", maxLength: 253 }, { name: "accessPolicyId", maxLength: 128 }],
    detail: { kind: "cloudflare-token", connection: null },
    ...over,
  });

export const CHOICES: SecretRequestChoices = {
  zones: [
    { id: "z1", name: "example.com", accountId: "a1", accountName: "Platform" },
    { id: "z2", name: "example.net", accountId: "a2", accountName: "Lab" },
  ],
  policies: [
    { id: "p1", name: "Staff only", accountId: "a1" },
    { id: "p2", name: "Lab members", accountId: "a2" },
  ],
};

/** Twelve hosts: on one another credential wins and one is in conflict. */
export const HOSTS: HostCredentialPreviewHost[] = [
  "build-linux-01", "build-linux-02", "build-linux-03", "build-mac-mini", "release-runner", "staging-api",
  "staging-web", "a-host-with-a-very-long-name-that-has-to-wrap.example.internal", "gpu-worker", "docs-server", "qa-windows", "backup-box",
].map((label, at) => ({ hostId: `h${at}`, label, outcome: at === 2 ? "overridden" : at === 5 ? "conflict" : "deliver", full: false }));
/** The same with one that holds as many credentials as a host can. */
export const FULL_HOSTS: HostCredentialPreviewHost[] = HOSTS.map((host) => ({ ...host, full: host.label === "docs-server" }));

export const hostCredential = (over: Partial<SecretRequestView> = {}, hosts = HOSTS): SecretRequestView =>
  item({
    kind: "host-credential",
    target: { type: "host-credential", id: null, name: "deploy-key" },
    fields: [{ name: "value", maxLength: 16384 }],
    detail: { kind: "host-credential", credential: { kind: "file", target: ".ssh/deploy_key", targets: [{ tag: "build" }, { tag: "release" }], replaceExisting: true }, hosts },
    ...over,
  });

export const webhook = (over: Partial<SecretRequestView> = {}): SecretRequestView =>
  item({
    kind: "workflow-webhook",
    target: { type: "workflow", id: "w1", name: "Deploy on push" },
    replaces: false,
    fields: [],
    detail: { kind: "workflow-webhook", workflow: { enabled: true, signature: true } },
    ...over,
  });

export const NEW_WEBHOOK: NewWebhook = { url: "/api/workflows/hooks/MARKEDwebhook0000path1111token", secret: "MARKEDsigning0000secret1111value" };
