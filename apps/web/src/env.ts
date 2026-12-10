import { defineEnvVars } from "@sveltejs/kit/env";

/**
 * Environment variables the web server reads when it starts: `public: true`
 * entries are imported from `$app/env/public` and also reach the browser, the
 * others from `$app/env/private` on the server only. A variable without a
 * `schema` must be set; return `undefined` from `schema` for an optional one.
 * See https://svelte.dev/docs/kit/environment-variables.
 *
 * PodoKit creates this file once and never overwrites it. `podo add` inserts the
 * variables a module needs above the marker below; add your own the same way.
 */
export const variables = defineEnvVars({
  // podokit:end:web-env
});
