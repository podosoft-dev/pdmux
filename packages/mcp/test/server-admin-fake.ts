import type { PdmuxServerAdminGateway } from "../src/index.js";

/** The server administration half of a fake fleet gateway: every call is noted with its arguments. */
export function fakeServerAdminGateway(note: <T>(name: string, value: T) => Promise<T>): PdmuxServerAdminGateway {
  const called = <T>(name: string, value: T, ...args: unknown[]): Promise<T> => note(args.length > 0 ? `${name}:${JSON.stringify(args[0])}` : name, value);
  const site = { settings: {}, hasFavicon: false, faviconVersion: null };
  const notifier = {
    pushover: { enabled: false, hasToken: false, hasUserKey: false },
    email: { enabled: false, recipients: [] },
    webhook: { enabled: false, hasUrl: false },
  };
  return {
    adminUsers: (query) => called("adminUsers", { items: [], total: 0 }, query),
    adminSessions: (query) => called("adminSessions", { items: [], nextCursor: null, total: 0 }, query),
    auditLogs: (query) => called("auditLogs", { entries: [], nextCursor: null }, query),
    auditActions: () => called("auditActions", []),
    agentAuthFailures: () => called("agentAuthFailures", []),
    siteSettings: () => called("siteSettings", site),
    siteSettingsSet: (settings) => called("siteSettingsSet", site, settings),
    notifierConfig: () => called("notifierConfig", notifier),
    notifierConfigSet: (change) => called("notifierConfigSet", notifier, change),
    notifierTest: () => called("notifierTest", { ok: true, channels: [] }),
    notifierDeliveries: (query) => called("notifierDeliveries", [], query),
    notifyTargetTest: (targetId) => called("notifyTargetTest", { ok: true }, targetId),
    authConfig: () =>
      called("authConfig", {
        social: {},
        catalog: [],
        smtp: { enabled: false, host: "", port: 587, secure: false, user: "", from: "", hasSecret: false },
        server: { requireEmailVerification: false, requireSignupApproval: false, allowDelete: false, hibp: false, auditLog: true, sessionIdleTimeoutMinutes: 0 },
        serverOverrides: [],
      }),
  };
}
