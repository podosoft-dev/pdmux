#!/usr/bin/env bun
/**
 * Exercise a route from the adapter's final output, not Vite's intermediate
 * graph. Bun bundler regressions can pass `vite build` and fail only when a
 * lazily loaded production route is evaluated.
 */

import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const buildRoot = new URL("../apps/web/build/", import.meta.url).pathname;
const requiredSources = ["src/lib/dashboard/terminal-relay.ts", "src/lib/dashboard/file-transfers/controller.svelte.ts"];
const importedSources = new Set();
// A container gets 10 seconds between SIGTERM and SIGKILL unless it is told otherwise.
const STOP_LIMIT_MS = 10_000;

async function importLazyRelayChunks(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  let imported = 0;
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      imported += await importLazyRelayChunks(path);
    } else if (entry.name.endsWith(".js.map")) {
      const sourceMap = await readFile(path, "utf8");
      const matched = requiredSources.filter((source) => sourceMap.includes(source));
      if (matched.length) {
        await import(pathToFileURL(path.slice(0, -4)).href);
        for (const source of matched) importedSources.add(source);
        imported += 1;
      }
    }
  }
  return imported;
}

const relayChunks = await importLazyRelayChunks(buildRoot);
if (relayChunks === 0) throw new Error("web build did not contain the terminal relay chunk");
for (const source of requiredSources) {
  if (!importedSources.has(source)) throw new Error(`web build did not contain ${source}`);
}

// ⚠ RUN IT THE WAY THE IMAGE DOES: the output alone, no node_modules above it, and
// Bun's auto-install off. Started inside the workspace, a server whose bundle left
// its dependencies external still found them in node_modules and passed, while the
// image (which copies only the build) could not start: `Cannot find package 'clsx'`
// with no network, or Bun fetched the packages from npm at startup with one.
const cwd = await mkdtemp(join(tmpdir(), "pdmux-web-smoke-"));
await cp(buildRoot, join(cwd, "build"), { recursive: true });
const child = Bun.spawn(["bun", "--no-install", "./build"], {
  cwd,
  // Port 1 refuses at once, so the smoke never reaches an API that happens to run here.
  env: { ...process.env, NODE_ENV: "production", PORT: "0", BACKEND_INTERNAL_URL: "http://127.0.0.1:1" },
  stdout: "pipe",
  stderr: "pipe",
});

const stderrPromise = new Response(child.stderr).text();
const stdoutReader = child.stdout.getReader();
const decoder = new TextDecoder();
let stdout = "";

async function listeningOrigin() {
  while (true) {
    const { done, value } = await stdoutReader.read();
    if (done) throw new Error(`web build exited before listening\n${stdout}`);
    stdout += decoder.decode(value, { stream: true });
    const match = /Listening on (https?:\/\/[^\s]+)/.exec(stdout);
    if (match?.[1]) return match[1];
  }
}

const timeout = new Promise((_, reject) => {
  setTimeout(() => reject(new Error("web build did not listen within 15 seconds")), 15_000);
});

let failure;
try {
  const origin = await Promise.race([listeningOrigin(), timeout]);
  const response = await fetch(new URL("/install.sh", origin), {
    headers: { host: "pdmux.example.com", "x-forwarded-proto": "https" },
  });
  const body = await response.text();

  if (response.status !== 200) throw new Error(`/install.sh returned ${response.status}: ${body.slice(0, 200)}`);
  if (!response.headers.get("content-type")?.startsWith("text/x-shellscript")) {
    throw new Error(`/install.sh returned ${response.headers.get("content-type") ?? "no content type"}`);
  }
  if (!body.startsWith("#!/bin/sh")) throw new Error("/install.sh did not return a shell script");

  // The image HEALTHCHECK and the Compose healthcheck probe this route, so it
  // must answer without the API.
  const health = await fetch(new URL("/healthz", origin));
  const healthBody = await health.text();
  if (health.status !== 200 || healthBody !== "ok\n") {
    throw new Error(`/healthz without the API returned ${health.status}: ${healthBody.slice(0, 200)}`);
  }
  if (health.headers.get("cache-control") !== "no-store") throw new Error("/healthz may be cached");

  // Without the API a protected page fails closed in the server hook, which
  // SvelteKit answers with the app-owned src/error.html rather than a layout.
  const page = await fetch(new URL("/hosts", origin), { headers: { accept: "text/html" } });
  const pageBody = await page.text();
  if (page.status !== 503) throw new Error(`/hosts without the API returned ${page.status}`);
  if (!pageBody.includes('<p class="status">503</p>') || !pageBody.includes("<h1>Service temporarily unavailable</h1>")) {
    throw new Error(`/hosts without the API did not serve src/error.html: ${pageBody.slice(0, 200)}`);
  }
} catch (error) {
  failure = error;
} finally {
  await stdoutReader.cancel().catch(() => undefined);
  child.kill("SIGTERM");
}

const stopStarted = performance.now();
const exited = await Promise.race([child.exited, Bun.sleep(STOP_LIMIT_MS).then(() => null)]);
const stopped = { "nothing open": Math.round(performance.now() - stopStarted) };
if (exited === null) {
  child.kill("SIGKILL");
  await child.exited;
  failure ??= new Error(`web build did not end within ${STOP_LIMIT_MS} ms of SIGTERM with nothing open`);
}
const stderr = await stderrPromise;

if (failure) {
  await rm(cwd, { recursive: true, force: true });
  console.error(stdout.trim());
  console.error(stderr.trim());
  throw failure;
}

/**
 * [TC-PDWEB-484] [TC-PDWEB-485] Stop the server as a deployment does, with a page open.
 *
 * The page is what the browser keeps after loading it: the document, rendered by the
 * server, and for a page of the shell its event stream, which is dialled again whenever
 * it ends. What the server renders must not keep it running, and the same page must get
 * its stream back from the next server on the same address.
 */
const json = (body, status = 200) => Response.json(body, { status });
// The two lookups behind every page, as the API answers them to a person signed in.
const SITE = {
  name: null, description: null, supportEmail: null, footerText: null, brandColor: null, themePreset: null, themeRadius: null,
  themeOverrides: null, termsUrl: null, privacyUrl: null, locale: null, timezone: null, maintenanceMode: null, allowSignup: null,
  hasFavicon: false, faviconVersion: null,
};
const now = new Date().toISOString();
const SESSION = {
  session: {
    id: "s".repeat(32), token: "t".repeat(32), userId: "u".repeat(32), createdAt: now, updatedAt: now,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), ipAddress: "127.0.0.1", userAgent: "smoke",
    activeOrganizationId: null, activeTeamId: null, impersonatedBy: null,
  },
  user: {
    id: "u".repeat(32), name: "Admin", email: "admin@example.com", emailVerified: true, image: null, createdAt: now, updatedAt: now,
    twoFactorEnabled: false, username: null, displayUsername: null, phoneNumber: null, phoneNumberVerified: null, role: "admin",
    banned: false, banReason: null, banExpires: null, signupApproved: true, locale: null,
  },
};
const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/site/settings") return json(SITE);
    if (pathname === "/api/auth/get-session") return json(SESSION);
    if (pathname === "/fleet/events") {
      const first = new TextEncoder().encode('data: {"type":"ready"}\n\n');
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(first); } }), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform" },
      });
    }
    // The shell draws itself without the rest, as it does when a read fails.
    return json({ success: false, error: { code: "NOT_FOUND", message: "NOT_FOUND", statusCode: 404, path: pathname, timestamp: now } }, 404);
  },
});

const port = await new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});
const origin = `http://127.0.0.1:${port}`;

async function startWeb() {
  const web = Bun.spawn(["bun", "--no-install", "./build"], {
    cwd,
    env: { ...process.env, NODE_ENV: "production", PORT: String(port), HOST: "127.0.0.1", BACKEND_INTERNAL_URL: `http://127.0.0.1:${api.port}` },
    stdout: "ignore",
    stderr: "inherit",
  });
  const deadline = Date.now() + 15_000;
  while (!(await fetch(`${origin}/healthz`).then((answer) => answer.ok, () => false))) {
    if (web.exitCode !== null || Date.now() > deadline) throw new Error("web build did not answer /healthz within 15 seconds");
    await Bun.sleep(50);
  }
  return web;
}

/** Ends the server with SIGTERM and returns how long that took. */
async function stopWeb(web, what) {
  const started = performance.now();
  web.kill("SIGTERM");
  const code = await Promise.race([web.exited, Bun.sleep(STOP_LIMIT_MS).then(() => null)]);
  if (code === null) {
    web.kill("SIGKILL");
    await web.exited;
    throw new Error(`web build did not end within ${STOP_LIMIT_MS} ms of SIGTERM with ${what} open`);
  }
  if (code !== 0) throw new Error(`web build ended with ${code} after SIGTERM with ${what} open`);
  return Math.round(performance.now() - started);
}

async function open(path) {
  const page = await fetch(origin + path, { headers: { accept: "text/html" }, redirect: "manual" });
  const body = await page.text();
  if (page.status !== 200 || !body.includes("data-sveltekit")) throw new Error(`${path} returned ${page.status}: ${body.slice(0, 200)}`);
}

/** A page's event stream: dialled again a second after it ended or was refused, until `close`. */
function eventStream() {
  const closing = new AbortController();
  const stream = { ready: 0, close: () => closing.abort() };
  void (async () => {
    while (!closing.signal.aborted) {
      try {
        const answer = await fetch(`${origin}/api/fleet/events`, { headers: { accept: "text/event-stream" }, signal: closing.signal });
        for await (const chunk of answer.body) if (new TextDecoder().decode(chunk).includes('"ready"')) stream.ready += 1;
      } catch { /* refused while no server listens, or closed below */ }
      await Bun.sleep(1_000);
    }
  })();
  return stream;
}

async function until(what, done) {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`The open page did not get ${what} within 10 seconds`);
    await Bun.sleep(50);
  }
}

let web;
let stream;
try {
  web = await startWeb();
  await open("/terminal");
  stopped["/terminal"] = await stopWeb(web, "a terminal's page");

  web = await startWeb();
  await open("/terminals");
  stream = eventStream();
  await until("its event stream", () => stream.ready === 1);
  stopped["/terminals"] = await stopWeb(web, "/terminals");

  web = await startWeb();
  await until("its event stream back from the next server", () => stream.ready === 2);
} finally {
  stream?.close();
  if (web && web.exitCode === null) {
    web.kill("SIGKILL");
    await web.exited;
  }
  await api.stop(true);
  await rm(cwd, { recursive: true, force: true });
}

console.log(
  "web production smoke passed: GET /install.sh returned an executable script, " +
    "/healthz answered 200 without the API, and /hosts without the API answered 503 with src/error.html",
);
console.log(`web production smoke: ended after SIGTERM in ms ${JSON.stringify(stopped)}, and an open page got its event stream back`);
