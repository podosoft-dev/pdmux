import { API_KEY_FORBIDDEN, AppException } from "@podosoft/podokit-contracts";
import { AUDIT_RECORDER, JOBS, type JobQueue, type Unsubscribe } from "@podosoft/podokit-runtime";
import { Elysia, t } from "elysia";
import {
  DATABASE,
  LOGGER,
  REQUEST_IDENTITY,
  type AppPlugin,
  type ElysiaPlugin,
  type PodokitModule,
  type RequestIdentity,
  type ServiceKey,
} from "../core/services";
import { NotifierSettings, type NotifierUpdate } from "./notifier-config";
import {
  notifyOperators,
  setNotifierConfigSource,
  setNotifierLogger,
  setOperatorRoute,
  type NormalizedNotification,
  type NotifyResult,
} from "./notifier";
import { SEVERITIES, TARGET_CHANNELS } from "./notify-channels";
import {
  DELIVER_JOB,
  NOTIFY_JOB,
  NotifyService,
  SWEEP_JOB,
  setNotifyService,
  type AuditNote,
  type NotifyRequest,
  type RuleInput,
  type TargetInput,
} from "./notify-service";
import { TELEGRAM_POLL_EVERY_MS, TELEGRAM_POLL_JOB, TelegramUpdates } from "./notify-telegram";
import { isLocaleTag } from "./notify-locale";

export const NOTIFIER_SETTINGS = Symbol("notifier-settings") as ServiceKey<NotifierSettings>;
export const NOTIFY_SERVICE = Symbol("notify-service") as ServiceKey<NotifyService>;
export const TELEGRAM_UPDATES = Symbol("notify-telegram") as ServiceKey<TelegramUpdates>;

const secretSchema = t.Optional(t.Nullable(t.String({ maxLength: 512 })));
const updateSchema = t.Object({
  pushover: t.Optional(t.Object({
    enabled: t.Optional(t.Boolean()),
    token: secretSchema,
    userKey: secretSchema,
  }, { additionalProperties: false })),
  email: t.Optional(t.Object({
    enabled: t.Optional(t.Boolean()),
    recipients: t.Optional(t.Array(t.String({ maxLength: 320 }), { maxItems: 20 })),
  }, { additionalProperties: false })),
  webhook: t.Optional(t.Object({
    enabled: t.Optional(t.Boolean()),
    url: t.Optional(t.Nullable(t.String({ maxLength: 2048 }))),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

const idParams = t.Object({ id: t.String({ pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$" }) });
const tokenParams = t.Object({ token: t.String({ pattern: "^[A-Za-z0-9_-]{20,64}$" }) });
// The language the page is shown in; the app's text in that language when it sent some.
const actionQuery = t.Object({ locale: t.Optional(t.String({ maxLength: 35 })) });
const settingsSchema = t.Record(t.String({ maxLength: 64 }), t.Nullable(t.String({ maxLength: 4096 })));
const severitySchema = t.Union(SEVERITIES.map((severity) => t.Literal(severity)));
const targetCreateSchema = t.Object({
  name: t.String({ minLength: 1, maxLength: 80 }),
  channel: t.String({ maxLength: 32 }),
  enabled: t.Optional(t.Boolean()),
  settings: t.Optional(settingsSchema),
}, { additionalProperties: false });
const targetUpdateSchema = t.Object({
  name: t.Optional(t.String({ minLength: 1, maxLength: 80 })),
  enabled: t.Optional(t.Boolean()),
  settings: t.Optional(settingsSchema),
}, { additionalProperties: false });
const ruleCreateSchema = t.Object({
  event: t.String({ minLength: 1, maxLength: 128 }),
  targetId: t.String({ maxLength: 36 }),
  minSeverity: t.Optional(severitySchema),
  throttleSeconds: t.Optional(t.Integer({ minimum: 0, maximum: 86_400 })),
  enabled: t.Optional(t.Boolean()),
}, { additionalProperties: false });
const ruleUpdateSchema = t.Partial(ruleCreateSchema);
const deliveriesQuery = t.Object({
  status: t.Optional(t.Union([t.Literal("queued"), t.Literal("sent"), t.Literal("failed")])),
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 200 })),
  before: t.Optional(t.String({ maxLength: 40 })),
});

async function requireAdmin(identity: RequestIdentity, request: Request): Promise<string> {
  const userId = await identity.userId(request);
  if (!userId) throw new AppException("AUTH_REQUIRED", "Authentication is required", 401);
  if (!(await identity.isAdmin(request))) {
    throw new AppException("ADMIN_REQUIRED", "Administrator access is required", 403);
  }
  return userId;
}

async function requireUser(identity: RequestIdentity, request: Request): Promise<string> {
  const userId = await identity.userId(request);
  if (!userId) throw new AppException("AUTH_REQUIRED", "Authentication is required", 401);
  return userId;
}

/**
 * A signed-in person, never an API key of any tier nor an administrator acting as
 * the person. A linked Telegram account and a notification's button both decide as
 * that person, so neither may be set up or pressed by anyone else. A press that
 * arrives from Telegram is no request here.
 * The identity module says how the request signed in; when it cannot say (an
 * identity without `credential`), the request is refused, not let through.
 */
async function requirePerson(identity: RequestIdentity, request: Request): Promise<string> {
  const userId = await requireUser(identity, request);
  const credential = identity.credential ? await identity.credential(request) : undefined;
  if (credential !== "session") {
    throw new AppException(API_KEY_FORBIDDEN, "Only the signed-in person can do this, not an API key or an administrator acting as them.", 403, {
      reason: "person-only",
    });
  }
  return userId;
}

/** The event an operator alert becomes for the notification rules. A message
 *  `notifyOperators()` cut goes out marked cut, so every target says so. */
export function operatorNotifyRequest(notification: NormalizedNotification): NotifyRequest {
  return {
    event: "operators",
    severity: notification.priority >= 1 ? "warning" : "info",
    title: notification.title,
    message: notification.message,
    ...(notification.url && /^https?:\/\//i.test(notification.url)
      ? { url: notification.url, ...(notification.urlTitle ? { urlTitle: notification.urlTitle } : {}) }
      : {}),
    ...(notification.truncated ? { truncated: true } : {}),
  };
}

const ADMIN = { tags: ["notifier"] };

export function notifierRoutes(
  settings: NotifierSettings,
  identity: RequestIdentity,
  service?: NotifyService,
  audit: (note: AuditNote) => void = () => {},
  send: () => Promise<NotifyResult> = () => notifyOperators({
    title: "Test notification",
    message: "Operator notifications are working. This is a test sent from the admin Settings page.",
    priority: 0,
  }),
  telegram?: TelegramUpdates,
): ElysiaPlugin {
  const app = new Elysia({ name: "podokit.notifier" })
    .get("/admin/notifier/config", async ({ request }) => {
      await requireAdmin(identity, request);
      return settings.describe();
    }, {
      detail: {
        ...ADMIN,
        summary: "Get the operator notification settings",
        description: "Administrators only. Secrets are reported as hasToken, hasUserKey, and hasUrl booleans.",
      },
    })
    .put("/admin/notifier/config", async ({ request, body }) => {
      const actorId = await requireAdmin(identity, request);
      const update = body as NotifierUpdate;
      const view = await settings.update(update);
      audit({
        action: "notifier.config.update",
        actorId,
        targetType: "notifier-config",
        targetId: "operators",
        targetLabel: "Operator notifications",
        // Which channels and fields changed, never their values.
        metadata: Object.fromEntries(Object.entries(update).map(([channel, fields]) => [channel, Object.keys(fields ?? {})])),
      });
      return view;
    }, {
      body: updateSchema,
      detail: {
        ...ADMIN,
        summary: "Update the operator notification settings",
        description: "Administrators only. Applies without a restart. A secret set to null is removed so its " +
          "environment variable applies again; an empty or absent secret keeps the stored value.",
      },
    })
    .post("/admin/notifier/test", async ({ request }) => {
      await requireAdmin(identity, request);
      settings.invalidate();
      return send();
    }, {
      detail: {
        ...ADMIN,
        summary: "Send a test operator notification",
        description: "Administrators only. Sends a fixed message to every enabled channel and returns each channel's result.",
      },
    });
  if (!service) return app;
  const routes = app
    .get("/admin/notifier/channels", async ({ request }) => {
      await requireAdmin(identity, request);
      return {
        channels: Object.entries(TARGET_CHANNELS).map(([type, channel]) => ({ type, fields: channel.fields })),
      };
    }, { detail: { ...ADMIN, summary: "List the channels a notification target can use, with their settings" } })
    .get("/admin/notifier/targets", async ({ request }) => {
      await requireAdmin(identity, request);
      return { targets: await service.listTargets() };
    }, { detail: { ...ADMIN, summary: "List notification targets", description: "Secrets are reported as booleans." } })
    .post("/admin/notifier/targets", async ({ request, body, set }) => {
      const actorId = await requireAdmin(identity, request);
      const target = await service.createTarget(body as TargetInput, actorId);
      set.status = 201;
      return target;
    }, { body: targetCreateSchema, detail: { ...ADMIN, summary: "Add a notification target" } })
    .patch("/admin/notifier/targets/:id", async ({ request, params, body }) => {
      const actorId = await requireAdmin(identity, request);
      return service.updateTarget(params.id, body as TargetInput, actorId);
    }, {
      params: idParams,
      body: targetUpdateSchema,
      detail: {
        ...ADMIN,
        summary: "Change a notification target",
        description: "A secret setting left out or empty keeps its stored value; null removes it.",
      },
    })
    .delete("/admin/notifier/targets/:id", async ({ request, params, set }) => {
      const actorId = await requireAdmin(identity, request);
      await service.deleteTarget(params.id, actorId);
      set.status = 204;
    }, { params: idParams, detail: { ...ADMIN, summary: "Remove a notification target and its rules" } })
    .post("/admin/notifier/targets/:id/test", async ({ request, params }) => {
      await requireAdmin(identity, request);
      return service.testTarget(params.id);
    }, { params: idParams, detail: { ...ADMIN, summary: "Send a test message to one target now" } })
    .get("/admin/notifier/rules", async ({ request }) => {
      await requireAdmin(identity, request);
      return { rules: await service.listRules() };
    }, { detail: { ...ADMIN, summary: "List notification rules" } })
    .post("/admin/notifier/rules", async ({ request, body, set }) => {
      const actorId = await requireAdmin(identity, request);
      const rule = await service.createRule(body as RuleInput, actorId);
      set.status = 201;
      return rule;
    }, {
      body: ruleCreateSchema,
      detail: {
        ...ADMIN,
        summary: "Add a notification rule",
        description: "`event` is an event name, a pattern where * matches any run of characters, or * for every event.",
      },
    })
    .patch("/admin/notifier/rules/:id", async ({ request, params, body }) => {
      const actorId = await requireAdmin(identity, request);
      return service.updateRule(params.id, body as RuleInput, actorId);
    }, { params: idParams, body: ruleUpdateSchema, detail: { ...ADMIN, summary: "Change a notification rule" } })
    .delete("/admin/notifier/rules/:id", async ({ request, params, set }) => {
      const actorId = await requireAdmin(identity, request);
      await service.deleteRule(params.id, actorId);
      set.status = 204;
    }, { params: idParams, detail: { ...ADMIN, summary: "Remove a notification rule" } })
    .get("/admin/notifier/deliveries", async ({ request, query }) => {
      await requireAdmin(identity, request);
      return { deliveries: await service.listDeliveries(query) };
    }, {
      query: deliveriesQuery,
      detail: {
        ...ADMIN,
        summary: "List recent notification deliveries, newest first",
        description: "Kept for 30 days. Pass the last entry's createdAt as `before` for the next page.",
      },
    })
    .get("/notify/actions/:token", async ({ request, params, query }) => {
      const userId = await requireUser(identity, request);
      return service.describeAction(params.token, await viewerLocale(service, userId, query.locale));
    }, {
      params: tokenParams,
      query: actionQuery,
      detail: { tags: ["notifier"], summary: "Describe a notification action link", description: "Requires a session." },
    })
    .post("/notify/actions/:token", async ({ request, params, query }) => {
      const userId = await requirePerson(identity, request);
      return service.performAction(params.token, userId, await viewerLocale(service, userId, query.locale));
    }, {
      params: tokenParams,
      query: actionQuery,
      detail: {
        tags: ["notifier"],
        summary: "Take a notification action",
        description: "Requires the person's own session; a request made with an API key, or by an administrator " +
          "acting as the person, gets 403 API_KEY_FORBIDDEN (reason `person-only`, or `read-only` for a read key). " +
          "The first confirmed action of a notification answers it; others then get 409 ACTION_USED.",
      },
    });
  return telegram ? routes.use(telegramLinkRoutes(identity, telegram)) : routes;
}

/** The page's language when the web app names it, else the viewer's preferred language, else the site's. */
async function viewerLocale(service: NotifyService, userId: string, given: string | undefined): Promise<string | null> {
  if (isLocaleTag(given)) return given;
  return (await service.locales.user(userId)) ?? service.locales.site();
}

function telegramLinkRoutes(identity: RequestIdentity, telegram: TelegramUpdates): ElysiaPlugin {
  const SELF = { tags: ["notifier"] };
  return new Elysia({ name: "podokit.notifier.telegram" })
    .get("/notify/telegram/link", async ({ request }) => {
      const userId = await requireUser(identity, request);
      return telegram.linkStatus(userId);
    }, {
      detail: {
        ...SELF,
        summary: "Get whether your Telegram account is linked",
        description: "Requires a session. `available` says whether a Telegram target answers buttons in the chat.",
      },
    })
    .post("/notify/telegram/link", async ({ request, set }) => {
      const userId = await requirePerson(identity, request);
      const code = await telegram.createLinkCode(userId);
      set.status = 201;
      set.headers["cache-control"] = "no-store";
      return code;
    }, {
      detail: {
        ...SELF,
        summary: "Create a one-time code that links a Telegram account to you",
        description: "Requires the person's own session, not an API key or an administrator acting as the person. " +
          "Send `/start <code>` to the bot within 10 minutes; a new code replaces " +
          "the previous one. A linked Telegram account answers notification buttons as you.",
      },
    })
    .delete("/notify/telegram/link", async ({ request, set }) => {
      const userId = await requirePerson(identity, request);
      await telegram.unlink(userId);
      set.status = 204;
    }, {
      detail: {
        ...SELF,
        summary: "Unlink your Telegram account",
        description: "Requires the person's own session, not an API key or an administrator acting as the person.",
      },
    });
}

const notifierPlugin: AppPlugin = ({ services }) =>
  notifierRoutes(
    services.resolve(NOTIFIER_SETTINGS),
    services.resolve(REQUEST_IDENTITY),
    services.resolve(NOTIFY_SERVICE),
    (note) => {
      void services.tryResolve(AUDIT_RECORDER)?.record(note).catch(() => {});
    },
    undefined,
    services.resolve(TELEGRAM_UPDATES),
  );

function isRequest(payload: unknown): payload is NotifyRequest {
  return typeof payload === "object" && payload !== null &&
    typeof (payload as { event?: unknown }).event === "string" &&
    typeof (payload as { title?: unknown }).title === "string" &&
    typeof (payload as { message?: unknown }).message === "string";
}

/**
 * Registers the notifier's job handlers and the sweep schedule.
 *
 * ⚠ A handler without `concurrency` shares one slot with every other such
 * handler on the local queue (jobs-local runs one of them at a time), so a job
 * that waits a long time holds all the others. The Telegram update reader waits
 * on a long poll for about 8 of every 10 seconds, and a delivery to an
 * unreachable target waits for its timeout, so each has a slot of its own.
 * Each handler's `stop` is added to `stops` as soon as it is registered, so a
 * failure part way still leaves the earlier ones to be stopped.
 */
export async function registerNotifierJobs(jobs: JobQueue, service: NotifyService, telegram: TelegramUpdates, stops: Unsubscribe[]): Promise<void> {
  stops.push(await jobs.process(DELIVER_JOB, async (payload) => {
    const id = (payload as { id?: unknown } | null)?.id;
    if (typeof id === "string") await service.deliver(id);
  }, { concurrency: 1 }));
  // Notifications the BullMQ worker process hands over (it has no database).
  stops.push(await jobs.process(NOTIFY_JOB, async (payload) => {
    if (isRequest(payload)) await service.notify(payload);
  }));
  stops.push(await jobs.process(SWEEP_JOB, () => service.sweep()));
  await jobs.schedule(SWEEP_JOB, SWEEP_JOB, {}, { everyMs: 10 * 60_000 }, { keepCompleted: 0, keepFailed: 10 });
  stops.push(await jobs.process(TELEGRAM_POLL_JOB, () => telegram.pollOnce(), { concurrency: 1 }));
}

export const notifierModule: PodokitModule = {
  name: "notifier",
  configure: (_env, services): void => {
    const database = services.resolve(DATABASE);
    // Resolved on use: a module such as logging may replace the logger later.
    const warn = (meta: Record<string, unknown>, message: string): void => {
      services.resolve(LOGGER).warn(meta, message);
    };
    const settings = new NotifierSettings(database.sql, database.provider, process.env, (key) => {
      warn({ key }, "Decrypt operator notification secret failed; check BETTER_AUTH_SECRET");
    });
    const service = new NotifyService({
      sql: database.sql,
      provider: database.provider,
      jobs: () => services.tryResolve(JOBS),
      logger: { warn },
      audit: (note) => {
        void services.tryResolve(AUDIT_RECORDER)?.record(note).catch(() => {});
      },
    });
    const telegram = new TelegramUpdates({
      sql: database.sql,
      service,
      logger: { warn },
      audit: (note) => {
        void services.tryResolve(AUDIT_RECORDER)?.record(note).catch(() => {});
      },
    });
    services.register(NOTIFIER_SETTINGS, settings);
    services.register(NOTIFY_SERVICE, service);
    services.register(TELEGRAM_UPDATES, telegram);
    // The update reader runs only while a Telegram target answers buttons in the chat.
    const syncTelegram = async (): Promise<void> => {
      const jobs = services.tryResolve(JOBS);
      if (!jobs) return;
      if ((await service.interactiveBots()).length > 0) {
        await jobs.schedule(TELEGRAM_POLL_JOB, TELEGRAM_POLL_JOB, {}, { everyMs: TELEGRAM_POLL_EVERY_MS }, {
          keepCompleted: 0,
          keepFailed: 10,
        });
      } else {
        await jobs.unschedule(TELEGRAM_POLL_JOB);
      }
    };
    // Never fails startup or a target change: a missing table (migrations not run yet) is logged.
    const syncTelegramQuietly = (): Promise<void> => syncTelegram().catch((error: unknown) => {
      warn({ reason: error instanceof Error ? error.name : "unknown" }, "Schedule the Telegram update reader failed");
    });
    service.onTargetsChanged(() => void syncTelegramQuietly());
    setNotifierConfigSource(() => settings.config());
    setNotifierLogger({ warn });
    setNotifyService(service);
    setOperatorRoute(async (notification) => {
      const outcome = await service.notify(operatorNotifyRequest(notification));
      return { delivered: outcome.deliveryIds.length };
    });

    const stops: Unsubscribe[] = [];
    services.onStart(async () => {
      const jobs = services.tryResolve(JOBS);
      if (!jobs) return;
      await registerNotifierJobs(jobs, service, telegram, stops);
      await syncTelegramQuietly();
    });
    services.register(Symbol("notify-jobs") as ServiceKey<Unsubscribe[]>, stops, async () => {
      for (const stop of stops.splice(0)) await stop();
      setNotifyService(null);
      setOperatorRoute(null);
    });
  },
  plugin: notifierPlugin,
};
