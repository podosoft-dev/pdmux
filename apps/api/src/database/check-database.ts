// Imported first by the API and by commands whose imports open the database, so
// that a database this app cannot use stops them with one line, not a stack trace:
// one that an installed module does not support, or one that its accounts are not in.
import { validateEnv } from "../config/env.validation";
import { assertModulesSupportProviders, UnsupportedProviderError } from "../config/provider-selection";
import { PROVIDERS } from "../config/providers";
import { databaseUrl } from "./database";
import { FormerSqliteFileError } from "./sqlite-file";

try {
  assertModulesSupportProviders(PROVIDERS);
  databaseUrl(validateEnv(process.env));
} catch (error) {
  // Any other error comes up again where the database is opened.
  if (error instanceof UnsupportedProviderError || error instanceof FormerSqliteFileError) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
