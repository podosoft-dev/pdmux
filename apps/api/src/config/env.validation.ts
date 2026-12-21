import { z } from "zod";
import { appEnvShape, refineAppEnv } from "./env.extensions";

// Schema-validated environment. Fails fast at boot if something is wrong.
// Application variables come from the owned env.extensions.ts.
const podokitShape = {
  NODE_ENV: z.string().default("development"),
  // The address the API listens on; 127.0.0.1 keeps it off the network.
  HOST: z.string().trim().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().default(5002),
  // Bytes one request body may hold; 128 MiB is Bun's default.
  API_MAX_REQUEST_BODY_SIZE: z.coerce.number().int().positive().default(128 * 1024 * 1024),
  // Seconds a connection may stay silent, 0 (never closed) to 255. Bun closes idle
  // connections on a 4-second sweep, so 35 outlasts the web proxy's 30-second
  // deadline. An empty value means unset rather than 0.
  API_IDLE_TIMEOUT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(0).max(255).default(35),
  ),
  // Seconds a stopping API gives in-flight requests before it force-closes them;
  // the web server reads the same variable with the same default. Streams and
  // WebSockets close at once. The cap keeps the value within Bun's timer range.
  SHUTDOWN_TIMEOUT: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.coerce.number().int().min(0).max(2_147_483).default(30),
  ),
  // Reverse proxies in front of the API whose forwarded header names the client;
  // the generated web proxy is one. 0 uses the socket peer.
  TRUSTED_PROXY_HOPS: z.coerce.number().int().nonnegative().default(0),
  TRUSTED_PROXY_HEADER: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9!#$%&'*+.^_`|~-]+$/, "must be an HTTP header name")
    .default("x-forwarded-for"),
  CORS_ORIGIN: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  // The SQLite file when DATABASE_URL is unset, relative to the API directory.
  SQLITE_PATH: z.string().trim().min(1).default("./data/podokit.sqlite"),
  // "true" starts an app whose accounts are in the file that its DATABASE_URL named
  // before, and does not name now, without them; see database/sqlite-file.ts.
  SQLITE_IGNORE_FORMER_FILE: z.enum(["true", "false", ""]).optional(),
  POSTGRES_HOST: z.string().default("localhost"),
  POSTGRES_PORT: z.coerce.number().default(5432),
  POSTGRES_USER: z.string().default("podokit"),
  POSTGRES_PASSWORD: z.string().default("podokit"),
  POSTGRES_DB: z.string().default("podokit"),
  DB_POOL_MAX: z.coerce.number().int().positive().default(20),
  DB_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
  DB_IDLE_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(30000),
  DB_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
  DB_AUTH_POOL_MAX: z.coerce.number().int().positive().default(10),
  // Set by podo dev for the API container: apply pending migrations before each
  // development start. Ignored in production.
  PODOKIT_DEV_MIGRATE: z
    .enum(["true", "false", ""])
    .optional()
    .transform((value) => value === "true"),
  READINESS_CHECK_TIMEOUT_MS: z.coerce.number().int().positive().default(800),
  READINESS_CACHE_MS: z.coerce.number().int().nonnegative().default(2000),
} satisfies z.ZodRawShape;

const redefined = Object.keys(appEnvShape).filter((name) => name in podokitShape);
if (redefined.length > 0) {
  throw new Error(`Invalid environment schema: env.extensions.ts redefines ${redefined.join(", ")}`);
}

const objectSchema = z.object({ ...podokitShape, ...appEnvShape });

export type AppEnv = z.infer<typeof objectSchema>;

const schema = objectSchema.superRefine((env, context) => refineAppEnv(env, context));

// Renamed settings fail loudly: falling back to the default would count and
// record every browser request under the web server's address.
const RENAMED: Record<string, string> = {
  RATE_LIMIT_TRUSTED_PROXY_HOPS: "TRUSTED_PROXY_HOPS",
  RATE_LIMIT_PROXY_HEADER: "TRUSTED_PROXY_HEADER",
};

export function validateEnv(config: Record<string, unknown>): AppEnv {
  for (const [previous, current] of Object.entries(RENAMED)) {
    if (config[previous] !== undefined) {
      throw new Error(`Invalid environment: ${previous} was renamed to ${current}.`);
    }
  }
  const parsed = schema.safeParse(config);
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${parsed.error.toString()}`);
  }
  return parsed.data;
}
