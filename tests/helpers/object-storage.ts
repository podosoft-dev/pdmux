import type { APIRequestContext } from "@playwright/test";

/**
 * Why tests that store objects cannot run, or null when they can. The API's
 * readiness check reads the configured object storage; when it is down (no
 * storage at S3_ENDPOINT, or one that refuses this app's credentials, for
 * example another project's MinIO on the same port) an upload would fail with
 * a 500 that says nothing about the cause. Those tests skip with this reason
 * instead. A storage that accepts the app's credentials but belongs to someone
 * else cannot be told apart from here: give each stack its own S3_ENDPOINT.
 */
export async function objectStorageProblem(request: APIRequestContext): Promise<string | null> {
  const response = await request.get("/api/health/ready");
  if (response.ok()) return null;
  const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
  const message = body?.error?.message ?? "";
  if (!message.includes("object-storage")) return null;
  return `the app's object storage is not ready (${message}); check that S3_ENDPOINT points at this app's own storage`;
}
