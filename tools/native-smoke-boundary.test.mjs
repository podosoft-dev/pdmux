import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { assertNativeSmokeMachine } from "./native-smoke-boundary.mjs";

const check = (platform, env, vm = true) => () => assertNativeSmokeMachine({ platform, env, isVm: () => vm });
const own = { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" };

test("[TC-PDDESKTOP-071] the packaged app starts only on a machine made for the job", () => {
  for (const platform of ["darwin", "win32"]) {
    expect(check(platform, { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" }, false)).not.toThrow();
    expect(check(platform, own)).toThrow("shared desktops");
    expect(check(platform, { PDMUX_DISPOSABLE_VM: "1" })).toThrow("disposable CI runner");
  }
  expect(check("darwin", { ...own, PDMUX_DISPOSABLE_VM: "1" })).not.toThrow();
  // A declaration on a physical Mac, a loose value, or another system does not open it.
  expect(check("darwin", { ...own, PDMUX_DISPOSABLE_VM: "1" }, false)).toThrow("not a virtual machine");
  expect(check("darwin", { ...own, PDMUX_DISPOSABLE_VM: "true" })).toThrow("shared desktops");
  expect(check("win32", { ...own, PDMUX_DISPOSABLE_VM: "1" })).toThrow("shared desktops");
});

test("[TC-PDDESKTOP-071] the smoke asks before it launches, and installing stays on GitHub's machines", () => {
  const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
  const smoke = read("./smoke-desktop.mjs");
  expect(smoke).toContain("if (!local) assertNativeSmokeMachine();\n");
  expect(smoke.indexOf("assertNativeSmokeMachine();")).toBeLessThan(smoke.indexOf("electron.launch("));
  const install = read("./verify-desktop-artifacts.mjs");
  expect(install).toContain('assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted", "Do not install on self-hosted runners");');
  expect(install).not.toContain("PDMUX_DISPOSABLE_VM");
});
