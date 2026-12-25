/** What the API answers, in the shapes of docs/CONTRACTS.md C12 (`@pdmux/core`) and the standard error envelope. */
import type { SecretRequestState, SecretRequestStored, SecretRequestView } from "@pdmux/core";

export const ID = "7f6a1c52-0b6e-4c53-9d2a-2a1f3f0f9a11";
export const LONG_ADDRESS = "https://jira-gateway.build.internal.example.com:8443/atlassian/tenants/platform-engineering/ex/jira/0f3c8e2a-7d41-4b8e-9a57-1c2d3e4f5a6b/rest/api";

export const LONG_HOST = "https://api.github.com.a-very-long-subdomain-that-goes-on-and-on-to-push-the-end-away.sign-in-accounts-verification.example.net/api/v3";

/** Stands for what the page shows. */
export const DIGEST = "0a1b2c3d";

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
    organization: { id: "o1", name: "Platform" },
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

export function refusal(status: number, code: string, details?: Record<string, unknown>): { status: number; body: string } {
  return { status, body: JSON.stringify({ success: false, error: { code, message: "refused", statusCode: status, path: "/secret-requests", ...(details ? { details } : {}) } }) };
}
