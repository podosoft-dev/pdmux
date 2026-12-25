import { desktopModule } from "./desktop/desktop.module";
import { initializeDesktopRuntime } from "./desktop/local-auth";
import { SETTINGS } from "./auth/auth.module";
import { postgresPool } from "./auth/db";
import { registerInheritedRoutes } from "./auth/inherited-routes";
import { registerKeyLimits } from "./auth/key-limits";
import { registerPersonOnlyRoutes } from "./auth/person-only-routes";
import { pathForLog } from "@pdmux/core";
import { RATE_LIMIT_ROUTES } from "@podosoft/podokit-runtime";
import { FILE_RESOLVE_BUDGET } from "./agents/file-resolve-budget";
import { CLAIMS_BUDGET } from "./claims/claims.contract";
import { API_KEY_SCOPES, LOGGER, REQUEST_GUARDS, type PodokitModule, type ServiceRegistry } from "./core/services";
import { surviveConnectionLoss } from "./database/connection-loss";
import { FILE_TRANSFER_BUDGET } from "./file-transfers/file-transfer-budget";
import { registerPlainNames } from "./mail/plain-names";
import { registerSmtpAddressRule } from "./mail/smtp-address";
import { registerPdmuxKeyScopes } from "./mcp/podokit-key-identity";
import { registerTargetAddressRule } from "./notifications/target-address";
import { CONNECTION_BUDGETS } from "./pdmux/connection-budgets";
import { pdmuxModule } from "./pdmux/pdmux.module";
import { registerSiteLinkRule } from "./settings/site-links";
import { SESSION_PICTURE_BUDGET } from "./terminal/session-picture";
import { vmModule } from "./vm/vm.module";
import { workflowModule } from "./workflows/workflow.module";

// This owned extension slot is never overwritten by `podo update`. Register
// application services during startup and add Elysia plugins without editing
// managed PodoKit files. The registry is frozen before the server starts, so
// service resolution never occurs on the request hot path.

export function configureServices(services: ServiceRegistry): void {
  // The request log of app.ts writes the path of each request, and some paths are secrets.
  const logger = services.tryResolve(LOGGER);
  if (logger) services.override(LOGGER, logger.child({}, { serializers: { path: pathForLog } }));
  // Each connection of Better Auth's pool that PostgreSQL ends gets one line, the one the operations guide names.
  // The logger is resolved on use: the logging module replaces it after this runs.
  if (postgresPool) {
    surviveConnectionLoss(postgresPool, (failure) => {
      services.tryResolve(LOGGER)?.warn({ dependency: "auth-db", ...failure }, "Database connection lost");
    });
  }
  services.onStart(() => initializeDesktopRuntime(async () => {
    await services.resolve(SETTINGS).setMany({ require2fa: false });
  }));
  const budgets = services.tryResolve(RATE_LIMIT_ROUTES);
  budgets?.register(FILE_TRANSFER_BUDGET);
  budgets?.register(FILE_RESOLVE_BUDGET);
  budgets?.register(CLAIMS_BUDGET);
  budgets?.register(SESSION_PICTURE_BUDGET);
  for (const budget of CONNECTION_BUDGETS) budgets?.register(budget);
  const keyScopes = services.tryResolve(API_KEY_SCOPES);
  if (keyScopes) registerPdmuxKeyScopes(keyScopes);
  registerPersonOnlyRoutes(services.resolve(REQUEST_GUARDS));
  registerInheritedRoutes(services.resolve(REQUEST_GUARDS));
  registerTargetAddressRule(services);
  registerSmtpAddressRule(services);
  // At start and not here: it takes the mail transport of the whole process, which a test that only configures
  // services would leave taken for the next one.
  services.onStart(registerPlainNames);
  registerSiteLinkRule(services);
  registerKeyLimits(services);
}

export const extensionModules: PodokitModule[] = [pdmuxModule, desktopModule, vmModule, workflowModule];
