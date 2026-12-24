import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

/** macOS says itself whether it runs under a hypervisor, so a physical Mac cannot be declared a VM by mistake. */
function insideMacVm() {
  return execFileSync("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"], { encoding: "utf8", timeout: 10_000 }).trim() === "1";
}

/**
 * The packaged application starts only on a machine nobody works on: it opens windows, starts terminal
 * sessions and leaves state behind. That is a GitHub machine, or a macOS VM made for this one job and
 * deleted after it, which the workflow has to declare with PDMUX_DISPOSABLE_VM=1.
 */
export function assertNativeSmokeMachine({ env = process.env, platform = process.platform, isVm = insideMacVm } = {}) {
  if (platform === "linux") return;
  assert.equal(env.GITHUB_ACTIONS, "true", "Non-Linux runs require a disposable CI runner");
  if (env.RUNNER_ENVIRONMENT === "github-hosted") return;
  assert.ok(platform === "darwin" && env.PDMUX_DISPOSABLE_VM === "1", "Do not run native smoke tests on shared desktops");
  assert.ok(isVm(), "PDMUX_DISPOSABLE_VM is set, but this Mac is not a virtual machine");
}
