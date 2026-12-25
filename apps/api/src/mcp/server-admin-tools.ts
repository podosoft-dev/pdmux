import type {
  AdminSessionBrief,
  AdminSessionsQuery,
  AdminUserBrief,
  AdminUsersQuery,
  AgentAuthFailureBrief,
  AuditLogBrief,
  AuditLogsQuery,
  AuthConfigBrief,
  NotifierConfigBrief,
  NotifierConfigChange,
  NotifierDeliveriesQuery,
  NotifierDeliveryBrief,
  NotifierTestResult,
  SiteSettingsBrief,
} from "@pdmux/mcp";

import type { AdminSessionsService } from "../admin-sessions/admin-sessions.service";
import type { AdminUsersService } from "../admin-users/admin-users.service";
import type { AgentAuthFailuresService } from "../agents/agent-auth-failures.service";
import { auditPageForKey } from "../audit/audit-for-keys";
import type { AuditService } from "../audit/audit.service";
import type { AuthConfigService } from "../auth-config/auth-config.service";
import { AppException } from "../common/app-exception";
import { assertStorable } from "../common/text-cut";
import type { NotifierSettings, NotifierUpdate } from "../notify/notifier-config";
import type { NotifyResult } from "../notify/notifier";
import type { NotifyService } from "../notify/notify-service";
import { assertKeySiteSettings } from "../settings/person-only-settings";
import { PUBLIC_SITE_KEYS, type SiteSettingsService } from "../site-settings/site-settings.service";
import { validateSiteSetting } from "../site-settings/site-settings.validation";

/**
 * The server administration tools' half of the gateway: what each admin route's service
 * answers, cut down to named fields, and the two changes those routes allow.
 *
 * ⚠ NOTHING HERE HANDS A SERVICE'S RESULT ON AS IT IS. A field added to a service later
 * (a session's token, a stored secret) stays behind until somebody names it here.
 *
 * ⚠ TYPE IMPORTS ONLY FOR THE MODULES THE DESKTOP BUILD SWAPS (`admin.module`,
 * `auth/auth.module`, the notifier). The services themselves arrive from `notify-admin.ts`.
 */

/** The services the routes call. `null` as a whole on the desktop, which has none of the routes. */
export interface FleetServerAdminTools {
  users: Pick<AdminUsersService, "list">;
  sessions: Pick<AdminSessionsService, "list">;
  audit: Pick<AuditService, "list" | "actions">;
  agentAuthFailures: Pick<AgentAuthFailuresService, "recent">;
  site: Pick<SiteSettingsService, "getAll" | "setMany">;
  authConfig: Pick<AuthConfigService, "describe">;
  /** `null` where the server has no notifier. */
  notifier: FleetNotifierTools | null;
}

export interface FleetNotifierTools {
  settings: Pick<NotifierSettings, "describe" | "update">;
  /** Sends the test notification `POST /admin/notifier/test` sends. */
  test: () => Promise<NotifyResult>;
  service: Pick<NotifyService, "listDeliveries" | "testTarget">;
}

export async function listUsers(tools: FleetServerAdminTools, query: AdminUsersQuery): Promise<{ items: AdminUserBrief[]; total: number }> {
  const page = await tools.users.list(query);
  return {
    items: page.items.map((user) => ({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      emailVerified: user.emailVerified,
      signupApproved: user.signupApproved,
      banned: user.banned,
      banReason: user.banReason,
      banExpires: user.banExpires,
      createdAt: user.createdAt,
    })),
    total: page.total,
  };
}

export async function listSessions(tools: FleetServerAdminTools, query: AdminSessionsQuery): Promise<{ items: AdminSessionBrief[]; nextCursor: string | null; total: number }> {
  const page = await tools.sessions.list(query);
  return {
    items: page.items.map((session) => ({
      id: session.id,
      userId: session.userId,
      userEmail: session.userEmail,
      userName: session.userName,
      ipAddress: session.ipAddress,
      userAgent: session.userAgent,
      impersonatedBy: session.impersonatedBy,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
    })),
    nextCursor: page.nextCursor,
    total: page.total,
  };
}

/** A metadata key that says what it holds is a secret. `tokenId` names a token and stays. */
const SECRET_NAME = /(token|secret|password|passwd|cookie|authorization|userkey)$/i;

/** A copy without any value kept under a secret's name, at any depth. A flag or a count stays. */
export function withoutSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, held]) =>
      SECRET_NAME.test(key) && held !== null && typeof held !== "boolean" && typeof held !== "number" ? [] : [[key, withoutSecrets(held)]],
    ),
  );
}

/** `namesCredentials`: whether the key may know what stored credentials are called. */
export async function listAuditLogs(tools: FleetServerAdminTools, query: AuditLogsQuery, namesCredentials: boolean): Promise<{ entries: AuditLogBrief[]; nextCursor: string | null }> {
  const page = await auditPageForKey(tools.audit, query, namesCredentials);
  return {
    entries: page.entries.map((entry) => ({
      id: entry.id,
      action: entry.action,
      actorId: entry.actorId ?? null,
      actorName: entry.actorName ?? null,
      actorEmail: entry.actorEmail ?? null,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      targetLabel: entry.targetLabel ?? null,
      ip: entry.ip ?? null,
      metadata: withoutSecrets(entry.metadata ?? null),
      createdAt: entry.createdAt,
    })),
    nextCursor: page.nextCursor,
  };
}

export async function listAgentAuthFailures(tools: FleetServerAdminTools): Promise<AgentAuthFailureBrief[]> {
  return (await tools.agentAuthFailures.recent()).map((row) => ({
    id: row.id,
    reason: row.reason,
    hostId: row.hostId,
    hostLabel: row.hostLabel,
    sourceIp: row.sourceIp,
    count: row.count,
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
  }));
}

export async function readSiteSettings(tools: FleetServerAdminTools): Promise<SiteSettingsBrief> {
  const all = await tools.site.getAll();
  return {
    settings: Object.fromEntries(PUBLIC_SITE_KEYS.map((key) => [key, all[key] ?? null])),
    hasFavicon: all.faviconContentType !== undefined,
    faviconVersion: all.faviconUpdatedAt ?? null,
  };
}

/** Every key is checked before any is saved. Answers the keys it saved, for the record. */
export async function changeSiteSettings(tools: FleetServerAdminTools, settings: Record<string, string>): Promise<string[]> {
  assertKeySiteSettings(settings);
  assertStorable(settings);
  const update = Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, validateSiteSetting(key, value)]));
  await tools.site.setMany(update);
  return Object.keys(update);
}

export function notifierOf(tools: FleetServerAdminTools): FleetNotifierTools {
  if (!tools.notifier) throw Object.assign(new Error("This server has no notifier"), { code: "NOTIFY_UNAVAILABLE" });
  return tools.notifier;
}

export async function readNotifierConfig(tools: FleetServerAdminTools): Promise<NotifierConfigBrief> {
  return notifierBrief(await notifierOf(tools).settings.describe());
}

function notifierBrief(view: NotifierConfigBrief): NotifierConfigBrief {
  return {
    pushover: { enabled: view.pushover.enabled, hasToken: view.pushover.hasToken, hasUserKey: view.pushover.hasUserKey },
    email: { enabled: view.email.enabled, recipients: [...view.email.recipients] },
    webhook: { enabled: view.webhook.enabled, hasUrl: view.webhook.hasUrl },
  };
}

/** What a tool may set in each channel, and the names the route keeps as secrets. */
const CHANNEL_FIELDS: Record<keyof NotifierConfigChange, readonly string[]> = {
  pushover: ["enabled"],
  email: ["enabled", "recipients"],
  webhook: ["enabled"],
};
const CHANNEL_SECRETS = ["token", "userKey", "url"];

/** Checks the whole change before the service writes any of it. Answers the channels' field names, for the record. */
export async function changeNotifierConfig(
  tools: FleetServerAdminTools,
  change: NotifierConfigChange,
): Promise<{ config: NotifierConfigBrief; fields: Record<string, string[]> }> {
  const notifier = notifierOf(tools);
  const sent = Object.entries(change).filter((entry): entry is [keyof NotifierConfigChange, Record<string, unknown>] => entry[1] !== undefined);
  const secret = sent.flatMap(([channel, values]) => Object.keys(values).filter((key) => CHANNEL_SECRETS.includes(key)).map((key) => `${channel}.${key}`));
  if (secret.length > 0) {
    throw new AppException("NOTIFY_SECRET_NOT_ACCEPTED", `${secret.join(", ")}: a person sets secrets on the admin Settings page`, 400, { secret });
  }
  const unknown = sent.flatMap(([channel, values]) => Object.keys(values).filter((key) => !CHANNEL_FIELDS[channel].includes(key)).map((key) => `${channel}.${key}`));
  if (unknown.length > 0) {
    throw new AppException("VALIDATION_ERROR", `Not a setting this tool changes: ${unknown.join(", ")}`, 400, { unknown });
  }
  const update = Object.fromEntries(sent) as NotifierUpdate;
  assertStorable({ ...update.email });
  const config = notifierBrief(await notifier.settings.update(update));
  return { config, fields: Object.fromEntries(sent.map(([channel, values]) => [channel, Object.keys(values)])) };
}

export async function sendNotifierTest(tools: FleetServerAdminTools): Promise<NotifierTestResult> {
  const result = await notifierOf(tools).test();
  return {
    ok: result.ok,
    channels: result.channels.map((channel) => ({
      channel: channel.channel,
      ok: channel.ok,
      skipped: channel.skipped,
      ...(channel.error !== undefined ? { error: channel.error } : {}),
    })),
  };
}

export async function listDeliveries(tools: FleetServerAdminTools, query: NotifierDeliveriesQuery): Promise<NotifierDeliveryBrief[]> {
  return (await notifierOf(tools).service.listDeliveries(query)).map((delivery) => ({
    id: delivery.id,
    event: delivery.event,
    severity: delivery.severity,
    targetId: delivery.targetId,
    targetName: delivery.targetName,
    channel: delivery.channel,
    status: delivery.status,
    attempts: delivery.attempts,
    title: delivery.title,
    lastError: delivery.lastError,
    createdAt: delivery.createdAt,
    sentAt: delivery.sentAt,
  }));
}

export async function testNotifyTarget(tools: FleetServerAdminTools, targetId: string): Promise<{ ok: boolean; error?: string }> {
  const result = await notifierOf(tools).service.testTarget(targetId);
  return { ok: result.ok, ...(result.error !== undefined ? { error: result.error } : {}) };
}

export async function readAuthConfig(tools: FleetServerAdminTools): Promise<AuthConfigBrief> {
  const view = await tools.authConfig.describe();
  return {
    social: Object.fromEntries(
      Object.entries(view.social).map(([id, provider]) => [
        id,
        { id: provider.id, enabled: provider.enabled, clientId: provider.clientId, redirectURI: provider.redirectURI, hasSecret: provider.hasSecret },
      ]),
    ),
    catalog: view.catalog.map((provider) => ({ id: provider.id, label: provider.label })),
    smtp: {
      enabled: view.smtp.enabled,
      host: view.smtp.host,
      port: view.smtp.port,
      secure: view.smtp.secure,
      user: view.smtp.user,
      from: view.smtp.from,
      hasSecret: view.smtp.hasSecret,
    },
    server: {
      requireEmailVerification: view.server.requireEmailVerification,
      requireSignupApproval: view.server.requireSignupApproval,
      allowDelete: view.server.allowDelete,
      hibp: view.server.hibp,
      auditLog: view.server.auditLog,
      sessionIdleTimeoutMinutes: view.server.sessionIdleTimeoutMinutes,
    },
    serverOverrides: [...view.serverOverrides],
  };
}
