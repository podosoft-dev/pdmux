// Checks over the e2e helpers this app owns, and over how its own specs use them. The specs themselves run on a
// stack; these run in CI's tool tests, so a spec that bypasses a helper fails here before anybody runs it.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { onceMoreAfterNetworkChange } from "../tests/helpers/pdmux-hydration.ts";
import { answerJson, continueRoute, fetchRoute, routeFailure, runInAnswer } from "../tests/helpers/pdmux-route.ts";

const ROOT = join(import.meta.dir, "..");
const LOCK = JSON.parse(readFileSync(join(ROOT, ".podokit/files.lock"), "utf8"));
const LOCKED = new Set(Object.keys(LOCK.files ?? LOCK));

/** The TypeScript files under tests/ that this app owns: everything PodoKit's lock does not list. */
function ownTestFiles() {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts")) found.push(relative(ROOT, path));
    }
  };
  walk(join(ROOT, "tests"));
  return found.filter((path) => !LOCKED.has(path));
}

/** Playwright's real message for a `route.fetch()` still waiting when its test ended, as a run log printed it. */
const ENDED = [
  "route.fetch: Test ended.",
  "Call log:",
  "  - → GET http://pdmux.localhost:28299/api/workflows/approvals",
  "    - user-agent: Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/151.0",
  "    - accept: */*",
  "    - cookie: better-auth.session_token=AbCdEf0123456789.signature%3D",
  "    - referer: http://pdmux.localhost:28299/terminals",
].join("\n");

describe("[TC-PDWEB-325] a failed route call reaches the reporter as one line with no request header", () => {
  test("Playwright's call log, cookie and all, is cut to its first line", () => {
    const line = routeFailure("route.fetch", new Error(ENDED));
    expect(line).toBe("route.fetch failed: Test ended.");
    expect(line).not.toContain("\n");
    expect(line.toLowerCase()).not.toContain("cookie");
    expect(line).not.toContain("session_token");
  });

  test("a header on the first line is taken out too, whatever its case", () => {
    for (const header of ["cookie", "Cookie", "set-cookie", "Authorization", "x-api-key"]) {
      const line = routeFailure("route.continue", new Error(`route.continue: ${header}: secret-value-123 was refused`));
      expect(line, header).not.toContain("secret-value-123");
      expect(line.toLowerCase(), header).not.toContain(header.toLowerCase());
    }
    expect(routeFailure("route.fetch", "not an Error\nwith a second line")).toBe("route.fetch failed: not an Error");
  });

  test("no spec or helper of this app calls route.fetch() or route.continue() itself", () => {
    // Those calls go through tests/helpers/pdmux-route.ts, which reduces their failure to one line.
    const direct = ownTestFiles()
      .filter((path) => path !== "tests/helpers/pdmux-route.ts")
      .flatMap((path) =>
        readFileSync(join(ROOT, path), "utf8")
          .split("\n")
          .flatMap((text, index) => (/(^|[^`.\w])route\.(fetch|continue)\(/.test(text) ? [`${path}:${index + 1}`] : [])),
      );
    expect(direct, "use fetchRoute() or continueRoute() from tests/helpers/pdmux-route.ts").toEqual([]);
  });
});

describe("[TC-PDWEB-414] a request left over at a test's end does not fail the test", () => {
  const refusing = (message) => {
    const refuse = () => Promise.reject(new Error(message));
    return { fetch: refuse, continue: refuse };
  };
  const settled = (promise) =>
    Promise.race([promise.then(() => "answered", (error) => error.message), new Promise((resolve) => setTimeout(resolve, 20, "pending"))]);

  test("a call that outlived its test or its page stays pending", async () => {
    for (const message of [ENDED, "route.continue: Target page, context or browser has been closed"]) {
      expect(await settled(fetchRoute(refusing(message))), message).toBe("pending");
      expect(await settled(continueRoute(refusing(message))), message).toBe("pending");
    }
  });

  test("a failure during the test is still told, in one line", async () => {
    const refused = "route.fetch: connect ECONNREFUSED 127.0.0.1:1\nCall log:\n  - cookie: secret";
    expect(await settled(fetchRoute(refusing(refused)))).toBe("route.fetch failed: connect ECONNREFUSED 127.0.0.1:1");
    expect(await settled(continueRoute(refusing("route.continue: the test ended the route twice")))).toBe("route.continue failed: the test ended the route twice");
  });

  test("reading an answer that went with the page stays pending, and any other reading failure is told", async () => {
    const answer = (message) => ({ json: () => Promise.reject(new Error(message)) });
    expect(await settled(answerJson(answer("apiResponse.json: Response has been disposed")))).toBe("pending");
    expect(await settled(answerJson(answer("Unexpected token '<'")))).toBe("response.json failed: Unexpected token '<'");
  });

  test("an answer with no run in it is passed on as it came, and one with a run is handed over", async () => {
    const passed = [];
    const route = { fulfill: async (options) => void passed.push(options) };
    const gone = { json: async () => ({ success: false, error: { code: "NOT_FOUND", statusCode: 404 } }) };
    expect(await runInAnswer(route, gone)).toBeNull();
    expect(passed).toEqual([{ response: gone }]);
    const body = { run: { id: "r1", steps: [] } };
    expect(await runInAnswer(route, { json: async () => body })).toBe(body);
    expect(passed).toHaveLength(1);
  });
});

describe("[TC-PDWEB-326] this app's specs and helpers wait for hydration through the app's wrapper", () => {
  test("no app-owned file but the wrapper imports PodoKit's hydration helper", () => {
    // tests/helpers/hydration.ts is PodoKit's (managed); tests/helpers/pdmux-hydration.ts adds the app's own check
    // (the app's error page with a 500) and re-exports what a spec needs. A file that imports the template directly
    // skips that check.
    const direct = ownTestFiles().filter(
      (path) =>
        path !== "tests/helpers/pdmux-hydration.ts" &&
        /from\s+["'](?:\.\.\/helpers|\.)\/hydration["']/.test(readFileSync(join(ROOT, path), "utf8")),
    );
    expect(direct, "import from tests/helpers/pdmux-hydration.ts instead").toEqual([]);
  });

  test("the wrapper is still what it says: it calls PodoKit's helper and checks the app's error page", () => {
    const wrapper = readFileSync(join(ROOT, "tests/helpers/pdmux-hydration.ts"), "utf8");
    expect(wrapper).toMatch(/from\s+"\.\/hydration"/);
    expect(wrapper).toContain('[data-testid="error-page"]');
    expect(LOCKED.has("tests/helpers/hydration.ts")).toBe(true);
    expect(LOCKED.has("tests/helpers/pdmux-hydration.ts")).toBe(false);
  });
});

describe("[TC-PDWEB-303] the app's error page gets the managed helper's one reload after a network change", () => {
  // A stack cannot make the browser drop a request with net::ERR_NETWORK_CHANGED (neither route.abort nor CDP has
  // that reason), so the rule is driven here with loads that answer as `attempt` does. The entries are in the
  // managed helper's format ("GET <url>: <error>"), which its own `networkChanged` reads.
  const failed = (message, failedRequests) => ({ url: "http://app/runs/1", message, trouble: { pageErrors: [], consoleErrors: [], failedRequests } });
  const dropped = ["GET http://app/@fs/app/packages/ui/dist/activity.js: net::ERR_NETWORK_CHANGED"];
  const run = async (answers) => {
    const notes = [];
    let loads = 0;
    const load = async () => answers[loads++] ?? null;
    const outcome = await onceMoreAfterNetworkChange(load, load, (text) => notes.push(text)).then(() => "passed", (error) => String(error));
    return { outcome, loads, notes };
  };

  test("a load spoiled by a network change is loaded once more, with the note", async () => {
    const { outcome, loads, notes } = await run([failed("Error 500 on the first load", dropped), null]);
    expect(outcome).toBe("passed");
    expect(loads).toBe(2);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("dropped 1 request(s) with net::ERR_NETWORK_CHANGED");
  });

  test("any other failure ends the test at once, and a second failure ends it too", async () => {
    const other = await run([failed("Error 500, nothing dropped", ["GET http://app/x.js: net::ERR_FAILED"]), null]);
    expect(other).toEqual({ outcome: "Error: Error 500, nothing dropped", loads: 1, notes: [] });
    const twice = await run([failed("first", dropped), failed("second", dropped)]);
    expect(twice.outcome).toBe("Error: second");
    expect(twice.loads).toBe(2);
    const fine = await run([null]);
    expect(fine).toEqual({ outcome: "passed", loads: 1, notes: [] });
  });
});
