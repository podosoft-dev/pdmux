import type { PodokitModule, ServiceKey } from "../../core/services";

export const API_KEY_VERIFIER = Symbol("desktop-api-key-verifier") as ServiceKey<{ isValid(provided: string): boolean }>;

// The shared factory keeps its lifecycle and guards. These server-only modules
// resolve here at desktop build time, so their implementations are never loaded.
export const storageModule: PodokitModule = { name: "desktop-excluded-s3" };
export const redisModule: PodokitModule = { name: "desktop-excluded-redis" };
export const apiKeyModule: PodokitModule = { name: "desktop-excluded-api-keys", configure: (_env, services): void => { services.register(API_KEY_VERIFIER, { isValid: () => false }); } };
export const eventsRedisModule: PodokitModule = { name: "desktop-excluded-redis-events" };
export const jobsModule: PodokitModule = { name: "desktop-excluded-bullmq" };
export const loggingModule: PodokitModule = { name: "desktop-excluded-server-logs" };
// No targets or rules to send to and nobody to page: the desktop shell is one person at their own screen.
export const notifierModule: PodokitModule = { name: "desktop-excluded-notifier" };
// `mcp/notify-admin.ts`: with no notifier, the MCP admin tools answer NOTIFY_UNAVAILABLE.
export const notifyAdminTools = (): null => null;
// The same file's other export: the desktop has none of those admin routes either.
export const serverAdminTools = (): null => null;
// `people/key-teams-server.ts`: no organizations, so the team routes and tools answer TEAMS_DISABLED.
export const keyTeams = (): null => null;
// `notifications/target-address.ts`: no notification target keeps a secret here.
export const registerTargetAddressRule = (): void => undefined;
// `secret-requests/secret-requests-server.ts`: no key asks for a value here, so its routes and tools answer SECRET_REQUESTS_UNAVAILABLE.
export const secretRequests = (): null => null;
// `auth/key-limits.ts`: no API key reaches the desktop, and it has none of those admin routes.
export const registerKeyLimits = (): void => undefined;
// `settings/site-links.ts`: it has no settings an administrator writes for a public footer.
export const registerSiteLinkRule = (): void => undefined;
// `mail/plain-names.ts`: the desktop sends no mail.
export const registerPlainNames = (): void => undefined;
// The same file's other export: no organizations, so nobody is invited.
export const keyInvitations = (): null => null;
