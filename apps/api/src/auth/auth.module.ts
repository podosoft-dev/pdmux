import type { Capabilities } from "@podosoft/podokit-contracts";
import { Elysia, t } from "elysia";
import { AUDIT_RECORDER, EVENTS } from "@podosoft/podokit-runtime";
import {
  ACCESS_POLICY,
  API_KEY_SCOPES,
  DATABASE,
  LOGGER,
  OPENAPI,
  REQUEST_GUARDS,
  REQUEST_IDENTITY,
  RESOLVED_SESSIONS,
  type AppPlugin,
  type PodokitModule,
  type ServiceKey,
} from "../core/services";
import {
  AuthConfigService,
  type AuthConfigUpdate,
} from "../auth-config/auth-config.service";
import { APP_FLAGS } from "../settings/flag-defaults";
import { flagUpdate, SettingsService } from "../settings/settings.service";
import { auditLogAvailable, authConfigStore } from "./auth-config-store";
import { getAuth, authRuntime, primeAuth } from "./auth-provider";
import { authHandlerRoutes } from "./auth-handler-routes";
import { cachedAuthOpenApiDocuments } from "./auth.openapi";
import { ROLE_NAMES } from "./permissions";
import { AuthService, createRequestIdentity } from "./auth.service";
import { apiKeyRoutes } from "./api-keys";
import { configureAuthQueryDatabase } from "./db";
import { configEvents, publishConfigChanged } from "./config-events";
import { setMailConfigStore } from "../mail/mailer";
import { membershipAudit } from "./membership-audit";
import {
  addMemberOnce,
  assertOrganizationsEnabled,
  authorizeMemberAddition,
  readMemberNames,
  readOrganizationRoles,
} from "./org-members";
import { createMemberships, MEMBERSHIPS, membershipChanges } from "./memberships";
import { assertTeamsEnabled, betterAuthTeamStore, TeamService } from "./org-teams";
import { teamRoutes } from "./team-routes";
import { LOCALE_MAX_LENGTH, normalizeUserLocale, userLocale } from "./account-locale";

export const AUTH = Symbol("auth") as ServiceKey<AuthService>;
export const SETTINGS = Symbol("settings") as ServiceKey<SettingsService>;
export const AUTH_CONFIG = Symbol("auth-config") as ServiceKey<AuthConfigService>;

const providerUpdateSchema = t.Object({
  enabled: t.Optional(t.Boolean()),
  clientId: t.Optional(t.String()),
  clientSecret: t.Optional(t.String()),
  redirectURI: t.Optional(t.String()),
  delete: t.Optional(t.Boolean()),
});

const authConfigUpdateSchema = t.Object({
  social: t.Optional(t.Record(t.String(), providerUpdateSchema)),
  smtp: t.Optional(t.Object({
    enabled: t.Optional(t.Boolean()),
    host: t.Optional(t.String()),
    port: t.Optional(t.Number()),
    secure: t.Optional(t.Boolean()),
    user: t.Optional(t.String()),
    pass: t.Optional(t.String()),
    from: t.Optional(t.String()),
  })),
  server: t.Optional(t.Object({
    requireEmailVerification: t.Optional(t.Nullable(t.Boolean())),
    requireSignupApproval: t.Optional(t.Nullable(t.Boolean())),
    allowDelete: t.Optional(t.Nullable(t.Boolean())),
    hibp: t.Optional(t.Nullable(t.Boolean())),
    auditLog: t.Optional(t.Nullable(t.Boolean())),
    sessionIdleTimeoutMinutes: t.Optional(t.Nullable(t.Number())),
  })),
});

const accountPlugin: AppPlugin = ({ services }) => {
  const authService = services.resolve(AUTH);
  const settings = services.resolve(SETTINGS);
  const authConfig = services.resolve(AUTH_CONFIG);
  const database = services.resolve(DATABASE);
  const audit = membershipAudit(() => services.tryResolve(AUDIT_RECORDER));

  return new Elysia({ name: "podokit.auth" })
    .use(authHandlerRoutes(authRuntime.handler))
    .use(apiKeyRoutes({
      auth: authService,
      enabled: async () => (await settings.flags()).apiKey,
      scopes: services.resolve(API_KEY_SCOPES),
    }))
    .use(teamRoutes({
      auth: authService,
      assertEnabled: async () => assertTeamsEnabled(await settings.flags()),
      teams: new TeamService({
        sql: database.sql,
        store: () => betterAuthTeamStore(getAuth()),
        changed: membershipChanges.publish,
      }),
      audit,
    }))
    .get("/account/me", async ({ request }) => {
      const session = await authService.requireSession(request);
      return session.user;
    }, {
      detail: { tags: ["account"], summary: "Get the current account" },
    })
    .get("/account/locale", async ({ request }) => {
      const session = await authService.requireSession(request);
      return { locale: userLocale(session.user) };
    }, {
      detail: {
        tags: ["account"],
        summary: "Get your preferred language",
        description: "Requires a session. `null` follows the site default.",
      },
    })
    .put("/account/locale", async ({ request, body }) => {
      const session = await authService.requireSession(request);
      const locale = normalizeUserLocale(body.locale);
      // The internal adapter writes a field that sign-up and update-user refuse
      // (`input: false`), and refreshes sessions kept in secondary storage.
      await (await getAuth().$context).internalAdapter.updateUser(session.user.id, { locale });
      return { locale };
    }, {
      body: t.Object({ locale: t.Nullable(t.String({ maxLength: LOCALE_MAX_LENGTH })) }),
      detail: {
        tags: ["account"],
        summary: "Set your preferred language",
        description: "Requires a session. A BCP 47 language tag, or `null` to follow the site default. " +
          "Signed-in pages render in this language.",
      },
    })
    .get("/account/require-2fa", async () => ({ require2fa: await settings.getBool("require2fa") }), {
      detail: { tags: ["account"], summary: "Get the two-factor enrolment policy" },
    })
    .get("/account/capabilities", async (): Promise<Capabilities> => {
      const [flags, snapshot] = await Promise.all([
        settings.flags(),
        authConfigStore.capabilitiesSnapshot(),
      ]);
      return {
        twoFactor: flags.twoFactor,
        magicLink: flags.magicLink,
        emailOtp: flags.emailOtp,
        username: flags.username,
        multiSession: flags.multiSession,
        phoneNumber: flags.phoneNumber,
        apiKey: flags.apiKey,
        passkey: flags.passkey,
        organization: flags.organization,
        teams: flags.organization && flags.teams,
        oidcProvider: flags.oidcProvider,
        require2fa: flags.require2fa,
        providers: snapshot.providers,
        deleteAccount: snapshot.allowDelete,
        emailVerification: snapshot.requireEmailVerification,
        signupApprovalRequired: snapshot.requireSignupApproval,
        passwordBreachCheck: snapshot.passwordBreachCheck,
        auditLog: auditLogAvailable(snapshot.auditLog),
        sessionIdleTimeoutMinutes: snapshot.sessionIdleTimeoutMinutes,
        roles: ROLE_NAMES,
        appFlags: Object.fromEntries(APP_FLAGS.map((flag) => [flag, flags[flag]])),
      };
    }, {
      detail: { tags: ["account"], summary: "Get authentication capabilities" },
    })
    .put("/account/settings", async ({ request, body }) => {
      await authService.requireAdmin(request);
      return settings.setMany(flagUpdate(body));
    }, {
      body: t.Record(t.String(), t.Boolean()),
      detail: { tags: ["account"], summary: "Update authentication feature flags" },
    })
    .get("/account/auth-config", async ({ request }) => {
      await authService.requireAdmin(request);
      return authConfig.describe();
    }, {
      detail: { tags: ["account"], summary: "Get authentication configuration" },
    })
    .put("/account/auth-config", async ({ request, body }) => {
      await authService.requireAdmin(request);
      return authConfig.update(body as AuthConfigUpdate);
    }, {
      body: authConfigUpdateSchema,
      detail: { tags: ["account"], summary: "Update authentication configuration" },
    })
    .post("/account/org-member", async ({ request, body, set }) => {
      assertOrganizationsEnabled(await settings.flags());
      const session = await authService.requireOrganization(request, body.organizationId);
      const role = await authorizeMemberAddition(database.sql, session.user.id, body.organizationId, body.role);
      const api = getAuth().api as unknown as {
        addMember: (options: {
          body: { organizationId: string; userId: string; role: string };
          headers: Headers;
        }) => Promise<unknown>;
      };
      const { organizationId, userId } = body;
      const result = await addMemberOnce(database.sql, userId, organizationId, () =>
        api.addMember({ body: { ...body, role }, headers: request.headers }));
      const { email, organization } = await readMemberNames(database.sql, userId, organizationId);
      await audit(request, session, {
        action: "organization.member_add",
        userId,
        email,
        details: { organizationId, organization, role },
      });
      set.status = 201;
      return result;
    }, {
      body: t.Object({
        organizationId: t.String({ minLength: 1 }),
        userId: t.String({ minLength: 1 }),
        role: t.String({ minLength: 1 }),
      }),
      detail: {
        tags: ["account"],
        summary: "Add an organization member",
        description: "Needs a role in the organization that may add members (owner, admin, or manager). " +
          "Only an owner can add another owner.",
      },
    });
};

export const authModule: PodokitModule = {
  name: "auth",
  configure: (_env, services): void => {
    const database = services.resolve(DATABASE);
    configureAuthQueryDatabase(database.sql);
    setMailConfigStore(authConfigStore);
    const accessPolicy = services.resolve(ACCESS_POLICY);
    const settings = new SettingsService(database.sql, authConfigStore, publishConfigChanged);
    const authService = new AuthService(settings, accessPolicy, {
      resolvedSessions: services.resolve(RESOLVED_SESSIONS),
      apiKeyScopes: services.resolve(API_KEY_SCOPES),
    });
    services.register(SETTINGS, settings);
    services.register(AUTH_CONFIG, new AuthConfigService(database.sql, database.provider));
    services.register(AUTH, authService, () => authService.close());
    services.register(MEMBERSHIPS, createMemberships(database.sql, membershipChanges));
    services.onStart(async () => {
      await primeAuth();
      // Optional: with an events provider, other replicas' settings writes apply
      // at once instead of at the next version probe, and MEMBERSHIPS listeners
      // hear about changes made on other replicas.
      const events = services.tryResolve(EVENTS);
      if (!events) return;
      const unavailable = (message: string) => (error: unknown): void => services.resolve(LOGGER).warn(
        { reason: error instanceof Error ? error.message : String(error) },
        message,
      );
      await Promise.all([
        configEvents.listen(events, () => authConfigStore.invalidate())
          .catch(unavailable("Settings change events are unavailable; replicas converge on the settings TTL")),
        membershipChanges.listen(events)
          .catch(unavailable("Membership change events are unavailable; listeners hear only this replica's changes")),
      ]);
    });
    services.override(REQUEST_IDENTITY, createRequestIdentity(
      authService,
      async (userId, organizationId) => (await readOrganizationRoles(database.sql, userId, organizationId)) !== null,
    ));
    accessPolicy.register("*", "/api/auth", "public");
    accessPolicy.register("*", "/api/auth/*", "public");
    accessPolicy.register("GET", "/account/capabilities", "public");
    const authOpenApiDocument = cachedAuthOpenApiDocuments();
    services.resolve(OPENAPI).register("better-auth", async () => {
      await primeAuth();
      return {
        document: await authOpenApiDocument(getAuth()),
        pathPrefix: "/api/auth",
      };
    });
    services.resolve(REQUEST_GUARDS).register(({ request }) => authService.guard(request));
  },
  plugin: accountPlugin,
};
