import { readFileSync } from "node:fs";
import { desktopClientProfile } from "./desktop-client-profile.js";
import adapter from "@sveltejs/adapter-bun";
// The source and not the package: the dev container does not rebuild `packages/*/dist`, and this config is read first.
import { pathForLog } from "../../packages/core/src/log-path.ts";
import { fileURLToPath } from "node:url";
import type { Config as SvelteKitConfig } from "@sveltejs/kit/vite";
import { loadEnv, type Plugin, type UserConfig, type UserConfigFnObject } from "vite";

// pdmux's additions to the managed vite.config.ts, merged with Vite's
// `mergeConfig`. The WebSocket paths in .podokit/dev.json reach the API through
// the managed configuration. PodoKit creates this file once and never overwrites it.

// pdmux's own SemVer, inlined at build time so the running app can say what it is.
// The ROOT package.json is the repo version — the one the changelog and the release
// tag agree on — and reading it here keeps the number in exactly one file. The agent
// has a SEPARATE version (agent/internal/cli/version.go) on purpose; do not conflate
// them, or a web-only release marks every host outdated.
const repoVersion = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    version?: string;
  }
).version;

// The web server's runtime dependencies are bundled by the managed vite.config.ts
// (`ssr.noExternal`, PodoKit 1.9.4+). The production image and the desktop app
// (apps/desktop/src/staging.ts copies apps/web/build-desktop) both ship the build
// without node_modules, and both builds read that config, so pdmux adds nothing here.

const inDocker = process.env.VITE_DOCKER === "1";
const desktopBuild = process.env.PDMUX_DESKTOP_BUILD === "1";

/**
 * Never let the dev server tell a browser to cache anything for a year.
 *
 * ⚠ THIS IS THE OTHER HALF OF THE `optimizeDeps.exclude` NOTE BELOW, AND IT IS THE HALF
 * THAT REACHED A REAL USER'S PHONE.
 *
 * Excluding the workspace packages stopped a REBUILD from minting a new `browserHash`. It
 * does nothing about the other ways that hash moves: a new dependency getting optimized
 * (`zod`, observed 2026-07-28), or the dep cache being cleared during a restart. And every
 * optimized dep is served as `<file>?v=<browserHash>` with:
 *
 *     Cache-Control: max-age=31536000,immutable      (measured)
 *
 * `immutable` means the browser may use its copy for a YEAR without ever asking again. That
 * is sound on a laptop, where the hash only moves while you are looking at it. Through a
 * public URL it is not: a phone that loaded the page once holds that graph, the hash moves
 * here, and the two are mixed on the next visit — two copies of the Svelte runtime, and
 * hydration dies in the instance where `init_operations()` never ran. The page paints once
 * and then shows 500, and NOTHING the server does afterwards reaches that browser, because
 * it has been told not to ask.
 *
 * Reported from an iPhone, where there is no "hard reload" to fall back on. Telling a user
 * to clear their cache is not a fix — this is.
 *
 * So `immutable` is downgraded to `no-cache` for Vite's module responses. The browser still keeps its
 * copy and still gets a 304 when nothing changed, so the cost is one conditional request per
 * module rather than a re-download; what it loses is the right to skip asking. Vite's own
 * issue for this is vitejs/vite#4736 — the dev server not sending `no-store` is a known
 * hazard, and this is the narrow version of that fix (revalidate, don't re-download).
 *
 * ⚠ THIS DOES NOT RESCUE A BROWSER THAT IS ALREADY HOLDING AN IMMUTABLE COPY — nothing
 * served can, by definition. Recovery is to mint a hash it has never seen: clear
 * `node_modules/.vite` and restart, which makes every URL new to it.
 *
 * ⚠ AND IT IS NOT A LICENCE TO SERVE `vite dev` TO REAL USERS. A dev page is ~293 module
 * requests where a production build is ~10, and every one of them is a chance to be stale
 * or to be redirected by an auth gateway. This removes the sharpest edge; the actual answer
 * for a public hostname is a built app.
 */
/** Optimized dependencies (`?v=<hash>`) and the paths Vite serves modules from. */
export function isViteModuleUrl(url: string): boolean {
  // An API route's own `?v=` (the versioned favicon) is not Vite's hash.
  if (url.startsWith("/api/")) return false;
  return /[?&]v=[0-9a-f]+(?:&|$)/.test(url) || url.startsWith("/node_modules/") || url.startsWith("/@");
}

const revalidateInDev: Plugin = {
  name: "pdmux-no-immutable-dev-cache",
  apply: "serve",
  // First among the plugins, as it was before vite.config.ts moved to PodoKit.
  enforce: "pre",
  configureServer(server) {
    // Installed BEFORE vite's own middlewares (this hook returns nothing rather than a
    // thunk), so the wrapper is already in place when the transform middleware sets its
    // header — wrapping `setHeader` is what makes this independent of which middleware
    // decides to cache, now or after a vite upgrade.
    server.middlewares.use((req, res, next) => {
      // Only Vite's own module URLs: an /api response passes through untouched, so
      // a long-lived header the API chose (profile images) still reaches the browser.
      if (!isViteModuleUrl(req.url ?? "")) {
        next();
        return;
      }
      const setHeader = res.setHeader.bind(res);
      res.setHeader = (name, value) =>
        setHeader(
          name,
          name.toLowerCase() === "cache-control" && String(value).includes("immutable") ? "no-cache" : value,
        );
      next();
    });
  },
};

/**
 * SvelteKit's dev server writes a line for each request, with its whole path and query, through Vite's logger. Some of
 * those addresses are secrets. The built web server writes no request line.
 */
export const hideSecretAddresses: Plugin = {
  name: "pdmux-hide-secret-addresses",
  apply: "serve",
  configureServer(server) {
    const { logger } = server.config;
    for (const level of ["info", "warn", "warnOnce", "error"] as const) {
      const write = logger[level];
      logger[level] = (message, options) => write.call(logger, pathForLog(message), options);
    }
  },
};

/**
 * Extra hostnames the dev server will answer to, from `DEV_ALLOWED_HOSTS`
 * (comma-separated; a leading dot means "and its subdomains", Vite's own spelling).
 *
 * WHY IT IS NEEDED: Vite refuses a request whose Host header it does not recognise —
 * a DNS-rebinding defence that is right for a dev server on a laptop. But a pdmux
 * dashboard is routinely reached through a tunnel on a real hostname, and the refusal
 * arrives as a bare "Blocked request. This host is not allowed." with a 403, which
 * reads as the app being broken rather than as a host allowlist doing its job.
 *
 * It stays opt-in and per-deployment rather than `allowedHosts: true`, so the
 * protection is only lifted for names somebody named.
 */
/**
 * ⚠ READ FROM `.env` HERE, NOT JUST `process.env`.
 *
 * A Vite config is loaded before anything else and does NOT get the `.env` file that
 * SvelteKit later hands the application — so a value that is plainly present in `.env`
 * is simply absent here unless it was exported into the shell first. The failure is
 * loud in the worst way: the dev server comes up fine, and every request through the
 * tunnel gets `Blocked request. This host is not allowed`, which reads as the app being
 * broken. It happened twice — after a manual restart, and again after a reboot brought
 * the server back without the export.
 *
 * `loadEnv` is Vite's own reader for exactly this. The shell still wins when it defines
 * the variable, so a one-off override works; otherwise the checked-in `.env` is enough
 * and a bare `bun run dev` is correct from any shell.
 */
const fileEnv = loadEnv(process.env.NODE_ENV ?? "development", fileURLToPath(new URL("../..", import.meta.url)), "");
const devAllowedHosts = (process.env.DEV_ALLOWED_HOSTS ?? fileEnv.DEV_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((host) => host.trim())
  .filter((host) => host !== "");

/**
 * Every icon `@pdmux/ui` imports. That package is excluded from pre-bundling (below), so the dependency scan never
 * reads it and each of its icons would be found by the first page that draws it. `[TC-PDWEB-302]` keeps this list
 * equal to the package's imports.
 */
export const UI_ICONS = ["activity", "arrow-down", "arrow-left", "arrow-right", "arrow-up", "binary", "bot", "box", "brain-circuit", "calendar", "chart-no-axes-column", "chevron-down", "chevron-right", "chevron-up", "chevrons-up-down", "circle-dashed", "circuit-board", "clipboard-paste", "cloud", "cog", "command", "container", "cookie", "copy", "corner-down-left", "cpu", "database", "ellipsis", "external-link", "file-pen-line", "fish", "focus", "fullscreen", "gauge", "gem", "hard-drive", "hexagon", "image-plus", "key-round", "laptop", "loader-circle", "lock", "maximize-2", "message-circle-question-mark", "minimize-2", "monitor", "network", "notebook-pen", "panels-top-left", "pencil-line", "plus", "rabbit", "replace", "scroll-text", "server", "shell", "ship-wheel", "sparkles", "square-chevron-right", "square-code", "square-dashed", "square-terminal", "terminal", "triangle-alert", "type", "workflow", "x"];
/**
 * Icons of the app itself that were found late. A cold scan reaches them (measured 2026-12-14), but a dev server
 * that keeps its dependency cache does not scan again while the lockfile and this config are unchanged, so an icon
 * a newer commit imports is found by the first page that draws it.
 */
const LATE_ICONS = ["brush-cleaning", "file-search", "flag", "flag-off", "hand-helping", "repeat", "route", "scan-search", "shield-check", "split", "step-forward", "ticket", "timer-off"];
/** The commit view's highlighter loads its languages on demand, so the scan never sees them. */
const HIGHLIGHT_LANGUAGES = ["bash", "css", "diff", "go", "ini", "javascript", "json", "markdown", "python", "shell", "sql", "typescript", "xml", "yaml"];

/**
 * One spelling of a file for both sides of the lookup below. On Windows `fileURLToPath`
 * answers with backslashes and the resolver with forward slashes, and the drive letter's
 * case is whatever the caller used; without this the swap would miss there and nowhere else.
 */
function fileKey(file: string): string {
  const posix = file.replaceAll("\\", "/");
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}
const appFile = (path: string): string => fileURLToPath(new URL(`./${path}`, import.meta.url));

/**
 * The modules a desktop build replaces, keyed by FILE, not by import specifier.
 *
 * ⚠ This used to be a `resolve.alias` on `#lib/…` specifiers. An alias only matches the
 * text of an import, so when the 2026-12 redesign moved the user menu's importers to
 * relative paths (`./shell-user-menu.svelte`), the desktop build silently shipped the web
 * menu: no sign-in, and an Account item for a route the desktop build leaves out. Only the
 * release's install smokes saw it. Matching the resolved file covers every importer, and
 * `tools/desktop-build-profile.test.mjs` checks that each one resolves to its replacement.
 */
const DESKTOP_MODULE_FILES: readonly (readonly [web: string, desktop: string])[] = [
  ["src/lib/dashboard/components/shell-user-menu.svelte", "src/lib/desktop/user-menu.svelte"],
  ["src/lib/components/impersonation-banner.svelte", "src/lib/desktop/empty.svelte"],
  ["src/lib/components/site-runtime.svelte", "src/lib/desktop/site-runtime.svelte"],
];
const DESKTOP_MODULES: Readonly<Record<string, string>> = Object.fromEntries(
  DESKTOP_MODULE_FILES.map(([web, desktop]) => [fileKey(appFile(web)), appFile(desktop).replaceAll("\\", "/")]),
);
const desktopModuleNames = DESKTOP_MODULE_FILES.map(([web]) => web.slice(web.lastIndexOf("/") + 1));

const desktopModules: Plugin = {
  name: "pdmux-desktop-modules",
  enforce: "pre",
  async resolveId(source, importer, options) {
    if (!importer || !desktopModuleNames.some((name) => source.endsWith(`/${name}`))) return null;
    const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
    const file = resolved?.id.split("?")[0];
    return (file && DESKTOP_MODULES[fileKey(file)]) || null;
  },
};

export const appViteConfig: UserConfig | UserConfigFnObject = {
  environments: {
    // Keep toolbelt's SSR no-op helpers in one real utility chunk. Separate empty
    // re-import chunks can collide in Bun's second bundling pass (oven-sh/bun#37576).
    // Client chunking and the adapter's normal code splitting remain enabled.
    ssr: { build: { rolldownOptions: { output: {
      codeSplitting: { groups: [{ name: "ssr-toolbelt", test: /node_modules\/svelte-toolbelt\// }] },
    } } } },
    /**
     * ⚠ RUN MODULES IN SOURCE ORDER, WHATEVER CHUNK THEY LAND IN.
     *
     * Rolldown merges modules into shared chunks, and the merge can tie chunks into an
     * import cycle that the source does not have (the core package cannot import the app).
     * SvelteKit then starts the app with concurrent dynamic imports, so which chunk of the
     * cycle runs first depends on which file arrives first. When a chunk runs before one it
     * reads at the top level, it reads `undefined`: the AI program list
     * (`lib/workflows/programs.ts`) mapped over core's `BUILTIN_PROGRAM_HINTS` before core's
     * chunk had run, and every page of a review build showed error 500 on iPhone (WebKit)
     * while Chromium happened to load the files in the other order. Which build has such a
     * chunk depends on how unrelated code moves the chunk boundaries, so it is turned off
     * for the whole client rather than worked around at one module. The cost is the init
     * helpers Rolldown wraps modules in: 2026-12-11 the client JS grew 4.2% (881 KB to
     * 918 KB gzipped, same 209 files). [TC-PDWEB-072]
     */
    client: { build: { rolldownOptions: { output: { strictExecutionOrder: true } } } },
  },
  /**
   * ⚠ THE DIRECTORY NAME IS LOAD-BEARING. RENAME IT TO EVICT A POISONED BROWSER.
   *
   * Optimized deps are served from this directory, so its name is part of every dep URL.
   * That is the only lever that can rescue a browser which cached those URLs before the
   * `immutable` downgrade above existed, and it is worth writing down why nothing else can:
   *
   *   - a dep's URL is `<name>.js?v=<hash of its own content>`, so it does NOT change when
   *     anything else does — the poisoned browser asks for exactly the URL it already has;
   *   - its cached copy was served `immutable`, so it never revalidates and the fresh bytes
   *     on this server are never seen;
   *   - the bytes it holds embed `chunk-XXXX.js?v=<that generation>`, and those chunk names
   *     move on every re-optimize. The result is a dep entry pointing at chunks that no
   *     longer exist: the import resolves to undefined and hydration dies on
   *     `Cannot read properties of undefined (reading 'call')`.
   *   - `Clear-Site-Data: "cache"` would work on Chrome and Firefox and NOT on Safari or
   *     anything on iOS, which is where this was reported from.
   *
   * Renaming the directory changes every dep URL at once, so a poisoned browser has nothing
   * cached under the new names and fetches clean — no cache clearing asked of the user, on
   * any platform. Bump the suffix again if this is ever needed a third time.
   *
   * Rotated on 2026-07-28 (`.vite` -> `.vite-2`) after an iPhone and a desktop Chrome were
   * both stuck on a pre-fix generation.
   */
  cacheDir: "node_modules/.vite-2",
  plugins: [revalidateInDev, hideSecretAddresses, ...(desktopBuild ? [desktopModules, {
    name: "pdmux-desktop-auth-client",
    enforce: "pre" as const,
    transform(code: string, id: string): string | undefined {
      if (id.replaceAll("\\", "/").endsWith("/@podosoft/podokit-api-client/dist/index.js")) return desktopClientProfile(code);
      return undefined;
    },
  }] : [])],
  // Read through `$lib/version.ts`, which is the only module that names it.
  define: { __PDMUX_VERSION__: JSON.stringify(repoVersion ?? "") },
  /**
   * The workspace packages are never pre-bundled.
   *
   * WHY, measured rather than guessed: `@pdmux/core` and `@pdmux/ui` are source-linked
   * and are rebuilt while the dev server runs. Each rebuild made vite re-optimize its
   * dependencies, which mints a new `browserHash` — the `?v=` on every optimized dep
   * URL. A browser tab that was already open keeps requesting the OLD hash, and vite
   * serves the file anyway (the parameter is only a cache-buster), so the tab ends up
   * with new chunk bytes mixed into an old module graph. Two copies of the Svelte
   * runtime then exist: hydration runs in the instance where `init_operations()` never
   * did, and dies on `first_child_getter` being undefined — "the page paints once and
   * goes blank", with a hash that keeps changing under it.
   *
   * Observed on 2026-07-27: the cache sat at `browserHash: b0b3c555` while the open tab
   * was still asking for `?v=7f71ef82`, three rebuilds behind. A fresh tab was always
   * fine, which is what made it look environmental for hours.
   *
   * Excluding them means a rebuild changes nothing about the dep graph: they are served
   * as ordinary source modules, no `?v=`, no re-optimization, nothing to strand.
   */
  /**
   * ⚠ `include` IS NOT A PERFORMANCE TWEAK HERE — IT STOPS THE HASH MOVING.
   *
   * `zod` is reached only through a dependency's own import, so vite does not find it in
   * its first scan. It discovers it on the first request that needs it, re-optimizes, and
   * logs:
   *
   *     ✨ new dependencies optimized: zod
   *     ✨ optimized dependencies changed. reloading
   *
   * That second pass mints a NEW `browserHash`, i.e. a new `?v=` on every optimized dep
   * URL — on EVERY server start, a few seconds in. A browser that loaded during those few
   * seconds is left pointing at the previous graph, which is the stranding this file's
   * other two notes are about. Naming it here means one optimize pass and one hash.
   *
   * If another `new dependencies optimized:` line ever appears in the dev log, add that
   * name here too rather than treating the reload as cosmetic.
   *
   * The workflow editor's graph libraries are imported only from its routes, which the
   * first scan does not reach either: opening the editor re-optimized and reloaded the
   * page mid-navigation (observed 2026-12-09).
   *
   * The same happened to the shell after the 2026-12 redesign (2026-12-13): the first page
   * that loaded it found twelve icons and the commit view's highlighter, re-optimized, and
   * reloaded. A sign-in that was on its way to `/account` landed back on `/login`, and two
   * pages open at that moment drew 500. A cold e2e stack hit it on every run.
   */
  optimizeDeps: {
    include: ["zod", "@xyflow/svelte", ...[...UI_ICONS, ...LATE_ICONS].map((icon) => `@lucide/svelte/icons/${icon}`), "highlight.js/lib/core", ...HIGHLIGHT_LANGUAGES.map((language) => `highlight.js/lib/languages/${language}`)],
    exclude: ["@pdmux/core", "@pdmux/ui", "@pdmux/protocol"],
  },
  // The dev container's host, port, and allowed hosts come from vite.config.ts.
  server: inDocker
    ? {}
    : {
        port: 5001,
        // Fail rather than silently move to 5002 — which is the API's port, and a web
        // app answering there would be a genuinely confusing half-hour.
        strictPort: true,
        /**
         * Naming external hostnames IS the statement that this dev server is reached
         * from somewhere else, so it also decides the bind address. Vite listens on
         * localhost only by default, which is right for a laptop but silently drops
         * every reverse proxy and container bridge in front of it — a host agent
         * dialling through one simply stops connecting, with nothing in any log to
         * say the port moved. With no `DEV_ALLOWED_HOSTS` the safe default stands.
         */
        host: devAllowedHosts.length > 0,
        ...(devAllowedHosts.length > 0 ? { allowedHosts: devAllowedHosts } : {}),
      },
};

/**
 * Application-owned SvelteKit options, such as `alias`, `csrf`, or `prerender`.
 * PodoKit sets `adapter` and `preprocess`, and `paths.origin` from
 * PODOKIT_BUILD_ORIGIN at build time. The managed hooks.server.ts applies
 * `csrf.trustedOrigins` in SvelteKit's place.
 */
export const appSvelteKitConfig: SvelteKitConfig = desktopBuild ? {
  adapter: adapter({ out: "build-desktop" }),
  files: { routes: ".desktop/routes" }, outDir: ".svelte-kit-desktop",
} : {};
