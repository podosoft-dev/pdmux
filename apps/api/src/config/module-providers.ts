import type { ProviderCapability } from "@podosoft/podokit-runtime";

/**
 * The installed modules that work with some providers only, and with which.
 * `podo add` writes a module's line. The API and the migration commands refuse a
 * provider that is missing here before they open the database; see
 * assertModulesSupportProviders in provider-selection.ts.
 */
export const MODULE_PROVIDERS: Readonly<Record<string, Partial<Record<ProviderCapability, readonly string[]>>>> = {
  // podokit:begin:module-providers
  // podokit:end:module-providers
};
