import { YAML } from "bun";
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function repositoryFile(relativePath: string): string {
  for (const root of [process.cwd(), resolve(process.cwd(), "../..")]) {
    const candidate = join(root, relativePath);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Repository file not found: ${relativePath}`);
}

const workflow = readFileSync(repositoryFile(".github/workflows/release.yml"), "utf8");
const desktopWorkflow = readFileSync(repositoryFile(".github/workflows/desktop.yml"), "utf8");
const nativeWorkflow = readFileSync(repositoryFile(".github/workflows/native-terminal.yml"), "utf8");
const probeWorkflow = readFileSync(repositoryFile(".github/workflows/macos-update-probe.yml"), "utf8");
const ciWorkflow = readFileSync(repositoryFile(".github/workflows/ci.yml"), "utf8");

describe("release workflow", () => {
  test("[TC-PDHOST-024] verifies native migration images without publishing from CI", () => {
    const job = ciWorkflow.match(/\n  migration-images:\n([\s\S]*?)(?=\n  [a-z][a-z-]*:|$)/)?.[1] ?? "";
    for (const fragment of [
      "contents: read",
      "arch: amd64",
      "runner: ubuntu-latest",
      "machine: x86_64",
      "arch: arm64",
      "runner: ubuntu-24.04-arm",
      "machine: aarch64",
      'test "$(uname -m)" = "$EXPECTED_MACHINE"',
      "platforms: linux/${{ matrix.arch }}",
      "load: true",
      "push: false",
      'bun tools/check-api-image-migrations.mjs "$API_IMAGE"',
      'bun tools/test-migration-upgrade.mjs "$API_IMAGE"',
    ]) expect(job).toContain(fragment);
    expect(job).not.toContain("packages: write");
    expect(job).not.toContain("secrets.");
    expect(job).not.toContain("setup-qemu");
  });
  test("[TC-PDHOST-024] gates releases on upgrades and final-image migration discovery", () => {
    expect(ciWorkflow).toContain("bun run test:migrations");
    expect(workflow).toContain("bun run test:migrations");
    expect(workflow).toContain('bun tools/check-api-image-migrations.mjs "$API_IMAGE"');
    expect(workflow.indexOf("Verify migrations in the final API image"))
      .toBeLessThan(workflow.indexOf("Hand the digests to the publish job"));
    const buildScript = readFileSync(repositoryFile("apps/api/scripts/build.mjs"), "utf8");
    expect(buildScript).toContain("migrations.json");
  });
  test("[TC-PDHOST-024] preserves multi-architecture images and agent assets", () => {
    for (const fragment of [
      "bun-version: 1.4.4",
      "workflow_dispatch:",
      "releaseTag:",
      "ref: ${{ inputs.releaseTag || github.ref }}",
      "RELEASE_TAG: ${{ inputs.releaseTag || github.ref_name }}",
      "Release tag must be a plain vX.Y.Z tag",
      "bun ci",
      "arch: amd64",
      "runner: ubuntu-latest",
      "arch: arm64",
      "runner: ubuntu-24.04-arm",
      "push-by-digest=true",
      "provenance: false",
      "docker buildx imagetools create",
      'expected 2 digests for $repo',
      "password: ${{ secrets.GITHUB_TOKEN }}",
      "name: agent-binaries",
      "sha256sum -c SHA256SUMS",
      "for arch in amd64 arm64",
      "pdmux-agent-*",
      "SHA256SUMS",
      "manifest.json",
      "tag_name: ${{ needs.verify.outputs.tag }}",
      "uses: ./.github/workflows/desktop.yml",
      "source_ref: ${{ inputs.releaseTag || github.ref_name }}",
      "needs: [verify, agent, build]",
      "needs: [verify, agent, publish-images, desktop]",
      "pattern: pdmux-*",
      "bun tools/merge-desktop-update-metadata.mjs",
      "DESKTOP-SHA256SUMS",
      "/tmp/desktop/*",
    ]) {
      expect(workflow).toContain(fragment);
    }

    expect(workflow.match(/uses: oven-sh\/setup-bun@v2/g)).toHaveLength(3);
    // The release attaches the agent bytes the installers embed instead of building them again.
    expect(workflow).not.toContain("build-agent-binaries");
    expect(workflow).not.toContain("actions/setup-go");

    expect(workflow).not.toContain("secrets.REGISTRY_USERNAME");
    expect(workflow).not.toContain("secrets.REGISTRY_PASSWORD");
    expect(workflow).not.toContain("npm ci");
  });

  test("[TC-PDHOST-024] tags the images without waiting for the desktop installers", () => {
    const jobs = (YAML.parse(workflow) as { jobs: Record<string, { needs?: string | string[]; steps?: { name?: string }[] }> }).jobs;
    const needs = (name: string): string[] => {
      const value = jobs[name]?.needs;
      return value === undefined ? [] : Array.isArray(value) ? value : [value];
    };
    const steps = (name: string): string[] => (jobs[name]?.steps ?? []).map(step => step.name ?? "");
    expect(needs("publish-images")).toEqual(["verify", "agent", "build"]);
    expect(needs("publish")).toEqual(expect.arrayContaining(["publish-images", "desktop"]));
    expect(steps("publish-images")).toContain("Join the per-architecture digests into one tag");
    expect(steps("publish-images")).toContain("Check both architectures carry the same agent binaries");
    expect(steps("publish")).not.toContain("Join the per-architecture digests into one tag");
    expect(steps("publish")).toContain("Attach release artifacts");
  });

  test("[TC-PDDESKTOP-009] packages only for releases or explicit manual runs", () => {
    const triggers = (text: string): string[] => Object.keys((YAML.parse(text) as { on: Record<string, unknown> }).on).sort();
    expect(triggers(desktopWorkflow)).toEqual(["workflow_call", "workflow_dispatch"]);
    expect(triggers(probeWorkflow)).toEqual(["workflow_dispatch"]);
    expect(triggers(nativeWorkflow)).toEqual(["workflow_call"]);
    expect(triggers(ciWorkflow)).toEqual(["pull_request", "push"]);
    expect(workflow).toContain("uses: ./.github/workflows/desktop.yml");
    for (const caller of [ciWorkflow, desktopWorkflow]) {
      const job = (YAML.parse(caller) as { jobs: Record<string, { uses?: string }> }).jobs["native-terminal"];
      expect(job?.uses).toBe("./.github/workflows/native-terminal.yml");
    }
    expect(nativeWorkflow).not.toContain("package-desktop");
    expect(nativeWorkflow).not.toContain("upload-artifact");
  });

  test("[TC-PDDESKTOP-068] only a proven web-only merge can omit native terminals", () => {
    type Job = { if?: string; needs?: string | string[]; steps?: { id?: string; run?: string; if?: string }[] };
    const jobs = (text: string) => (YAML.parse(text) as { jobs: Record<string, Job> }).jobs;
    const ci = jobs(ciWorkflow);
    const inputs = ci["native-inputs"]!;
    expect(inputs.if).toBe("github.event_name == 'pull_request'");
    expect(ci["native-terminal"]?.needs).toEqual(["already-tested", "native-inputs"]);
    expect(ci["native-terminal"]?.if).toBe("${{ !cancelled() && needs.already-tested.outputs.skip != 'true' && (github.event_name != 'pull_request' || needs.native-inputs.result != 'success' || needs.native-inputs.outputs.unchanged != 'true') }}");
    expect(ci.verify?.needs).not.toContain("native-terminal");
    expect(jobs(desktopWorkflow)["native-terminal"]?.if).toBeUndefined();
    const compare = inputs.steps?.find((step) => step.id === "compare");
    expect(compare?.if).toBe("steps.source.outcome == 'success'");

    // Use real merge parents, and run the exact script the runner executes. A pre-push
    // hook can leave Git pointing at the outer repository even when cwd changes.
    const cwd = mkdtempSync(join(tmpdir(), "native-scope-"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, env, encoding: "utf8" }).trim();
    const add = (path: string) => {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), "fixture");
      git("add", "--", path);
    };
    try {
      git("init", "-q");
      add("agent/session.go");
      const base = git("commit-tree", git("write-tree"), "-m", "base");
      const check = (paths: string[], omit: boolean, wrongParent = false) => {
        git("read-tree", base);
        for (const path of paths) {
          if (path.startsWith("-")) git("update-index", "--force-remove", path.slice(1));
          else add(path);
        }
        const tree = git("write-tree");
        const tip = git("commit-tree", tree, "-p", base, "-m", "tip");
        const merge = git("commit-tree", tree, "-p", base, "-p", tip, "-m", "merge");
        git("update-ref", "HEAD", merge);
        const output = join(cwd, "output");
        writeFileSync(output, "");
        execFileSync("bash", ["-e", "-o", "pipefail", "-c", compare!.run!], {
          cwd, env: { ...env, GITHUB_SHA: merge, BASE: base, TIP: wrongParent ? base : tip, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(cwd, "summary") },
        });
        expect(readFileSync(output, "utf8"), paths.join(", ")).toBe(omit ? "unchanged=true\n" : "");
      };
      check(["apps/web/src/page.svelte", "apps/api/routes.ts", "docs/CI.md"], true);
      check(["apps/api/package.json", "bun.lock", ".podokit/manifest.json", ".podokit/files.lock"], true);
      check(["apps/web/src/page.svelte"], false, true);
      check(["-agent/session.go", "apps/api/session.go"], false);
      for (const path of ["agent/go.mod", "packages/protocol/src/frame.ts", "apps/desktop/src/main.ts",
        ".github/workflows/native-terminal.yml", ".github/workflows/ci.yml", "apps/web/static/agent/sums", "other"]) {
        check(["apps/web/src/page.svelte", path], false);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("[TC-PDDESKTOP-009] publishes only native desktop distributables", () => {
    for (const fragment of [
      "workflow_call:",
      "runner: macos-15-intel",
      "runner: macos-26",
      "runner: windows-2025",
      "runner: ubuntu-24.04",
      "latest-mac-${{ matrix.artifact }}.yml",
      "apps/desktop/release/*.AppImage",
      "apps/desktop/release/*.dmg",
      "apps/desktop/release/*.exe",
      "apps/desktop/release/latest*.yml",
    ]) {
      expect(desktopWorkflow).toContain(fragment);
    }
    expect(desktopWorkflow).not.toContain("path: apps/desktop/release/**");

    // One agent build feeds every installer, so all packages embed the same bytes.
    const agent = desktopWorkflow.match(/\n  agent:\n([\s\S]*?)(?=\n  [a-z][a-z-]*:\n|$)/)?.[1] ?? "";
    const packageJob = desktopWorkflow.match(/\n  package:\n([\s\S]*?)(?=\n  [a-z][a-z-]*:\n|$)/)?.[1] ?? "";
    expect(agent).toContain("uses: ./.github/workflows/agent-binaries.yml");
    const shared = readFileSync(repositoryFile(".github/workflows/agent-binaries.yml"), "utf8");
    expect(shared).toContain("bun tools/agent-artifacts.mjs --signed");
    expect(shared).toContain("name: agent-binaries");
    expect(workflow).toContain("agent_artifact: ${{ needs.agent.outputs.artifact_name }}");
    expect(workflow.match(/build-contexts: pdmux-agent-artifacts=/g)).toHaveLength(2);
    expect(workflow).toContain('bun tools/verify-agent-images.mjs "$API_IMAGE" "$WEB_IMAGE" "$AGENT_CONTEXT"');
    expect(workflow.indexOf("Verify agent distribution in final images")).toBeLessThan(workflow.indexOf("Hand the digests to the publish job"));
    expect(packageJob).toContain("needs: agent");
    expect(packageJob).toContain("inputs.agent_artifact || 'agent-binaries'");
    expect(packageJob).not.toContain("actions/setup-go");
    const nativeJob = nativeWorkflow;
    expect(nativeJob).toContain("runner: [ubuntu-24.04, macos-26, windows-2025]");
    expect(nativeJob).toContain("./internal/session ./cmd/pdmux-agent");
    expect(nativeJob).toContain("TestWindowsConPTY|TestNative");
    const preserveSource = 'cp -R apps/web/static/agent "$RUNNER_TEMP/agent-source"';
    expect(packageJob).toContain(preserveSource);
    expect(packageJob.indexOf(preserveSource)).toBeLessThan(packageJob.indexOf("tar -xf .agent-binaries/agent-binaries.tar"));
    expect(packageJob).toContain("PDMUX_AGENT_SOURCE_ROOT: ${{ runner.temp }}/agent-source");
    const platformVerifier = desktopWorkflow.split("\n  verify-platforms:\n")[1] ?? "";
    expect(platformVerifier).toContain("path: .agent-reference");
    expect(platformVerifier).toContain("tar -xf .agent-reference/agent-binaries.tar -C .agent-reference");
    expect(platformVerifier).not.toContain('tar -xf "$RUNNER_TEMP/agent-reference');
  });

  test("[TC-PDDESKTOP-009] sends Intel macOS stapler lookups over TCP before stapling or validating", () => {
    // macos-15-intel drops stapler's HTTP/3 connection to Apple's CloudKit ticket
    // service; the 0.17.10 Intel package failed twice on it (stapler 68, -1005).
    const block = "block drop out quick proto udp from any to any port 443";
    const packageJob = desktopWorkflow.match(/\n  package:\n([\s\S]*?)(?=\n  [a-z][a-z-]*:\n|$)/)?.[1] ?? "";
    const verifyMac = desktopWorkflow.match(/\n  verify-macos:\n([\s\S]*?)(?=\n  [a-z][a-z-]*:\n|$)/)?.[1] ?? "";
    for (const [job, stapling] of [[packageJob, "Package macOS release with Developer ID and notarization"], [verifyMac, "Verify final macOS packages on a clean runner"]] as const) {
      expect(job).toContain(block);
      expect(job).toContain("runner.arch == 'X64'");
      expect(job.indexOf(block)).toBeLessThan(job.indexOf(stapling));
    }
  });

  test("[TC-PDDESKTOP-009] restricts stable signing to macOS releases and independently verifies artifacts", () => {
    expect(workflow).toContain("signed: true");
    expect(desktopWorkflow).toContain("'desktop-signing' || 'desktop-build'");
    expect(desktopWorkflow).toContain("runner.os == 'macOS' && inputs.signed");
    expect(desktopWorkflow).toContain("bun tools/release-macos-signing.mjs");
    expect(desktopWorkflow).toContain("bun tools/package-macos-desktop.mjs --ci-probe");
    expect(desktopWorkflow).not.toContain("DESKTOP_APPLE_");
    const verify = desktopWorkflow.split("\n  verify-macos:\n")[1] ?? "";
    expect(verify).toContain('bun tools/verify-macos-desktop.mjs "$PACKAGE_DIRECTORY" --runtime');
    expect(verify).not.toContain("secrets.");
    expect(verify).not.toContain("add-trusted-cert");
    expect(desktopWorkflow).toContain("bun tools/probe-macos-developer-id-update.mjs --verify");
    const updateVerifier = desktopWorkflow.match(/\n  verify-update-probe:\n([\s\S]*?)(?=\n  [a-z][a-z-]*:|$)/)?.[1] ?? "";
    expect(updateVerifier).toContain("needs: prepare-update-probe");
    expect(updateVerifier).not.toContain("secrets.");
  });

  test("[TC-PDHOST-024] rejects committed agent metadata that is stale", () => {
    for (const fragment of [
      "Capture committed agent metadata",
      'git show HEAD:"$dir/SHA256SUMS"',
      "del(.builtAt)",
      "Committed agent checksums differ from this source",
      "Committed agent manifest differs from this source",
    ]) {
      expect(ciWorkflow).toContain(fragment);
    }
  });

  test("[TC-PDHOST-024] vets the agent for every release target, in CI and in preflight, from the release build's list", () => {
    const steps = (YAML.parse(ciWorkflow) as { jobs: Record<string, { steps?: { name?: string; run?: string }[] }> }).jobs["agent-binaries"]?.steps ?? [];
    const build = steps.findIndex(step => step.run === "bun run build:agent");
    const vet = steps.findIndex(step => step.run === "tools/vet-agent-targets.sh");
    expect(build).toBeGreaterThanOrEqual(0);
    expect(vet).toBeGreaterThan(build);
    expect(readFileSync(repositoryFile("tools/preflight.sh"), "utf8")).toContain("\ttools/vet-agent-targets.sh\n");
    const script = readFileSync(repositoryFile("tools/vet-agent-targets.sh"), "utf8");
    expect(script).toContain("bun tools/build-agent-binaries.mjs --targets");
    expect(script).toContain('GOOS="${target%/*}" GOARCH="${target#*/}" CGO_ENABLED=0 go vet ./...');
  });

  test("[TC-PDDESKTOP-060] the release body is the changelog section plus the macOS text, from a file", () => {
    const steps = (YAML.parse(workflow) as { jobs: { publish: { steps: { name?: string; run?: string; with?: Record<string, unknown> }[] } } }).jobs.publish.steps;
    const names = steps.map(step => step.name);
    const write = names.indexOf("Write the release body");
    const attach = names.indexOf("Attach release artifacts");
    expect(write).toBeGreaterThan(-1);
    expect(write).toBeLessThan(attach);
    expect(steps[write]?.run).toContain("tools/release-notes.mjs");
    expect(steps[write]?.run).toContain("Developer ID signing and Apple notarization");
    expect(steps[attach]?.with?.body_path).toBe("/tmp/release-body.md");
    expect(steps[attach]?.with?.body).toBeUndefined();
    expect(steps[attach]?.with?.generate_release_notes).toBe(true);
  });

  // GitHub's implicit `success()` on a job looks at every ancestor, not only the jobs in
  // its own `needs`. A release passes `agent_artifact`, so desktop's `agent` job is
  // skipped and `package` runs through its own `!cancelled()` condition; a verifier
  // without an explicit condition was then skipped on every release.
  test("[TC-PDDESKTOP-009] runs downstream jobs of a job that tolerates a skipped need", () => {
    const tolerates = (condition: unknown): boolean => typeof condition === "string" && /!cancelled\(\)|always\(\)/.test(condition);
    for (const [file, text] of [["release.yml", workflow], ["desktop.yml", desktopWorkflow]] as const) {
      const jobs = (YAML.parse(text) as { jobs: Record<string, { needs?: string | string[]; if?: unknown }> }).jobs;
      for (const [name, job] of Object.entries(jobs)) {
        const needs = job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs];
        const tolerant = needs.filter(need => tolerates(jobs[need]?.if));
        if (tolerant.length === 0) continue;
        expect(tolerates(job.if), `${file} ${name} must not inherit the skipped ancestor of ${tolerant.join(", ")}`).toBe(true);
        for (const need of needs) expect(String(job.if), `${file} ${name} still requires ${need} to succeed`).toContain(`needs.${need}.result == 'success'`);
      }
    }
    for (const [verifier, built] of [["verify-macos", "package"], ["verify-platforms", "package"], ["verify-apple-silicon", "package-apple-silicon"]] as const) {
      expect((YAML.parse(desktopWorkflow) as { jobs: Record<string, { if?: unknown }> }).jobs[verifier]?.if).toBe(`\${{ !cancelled() && needs.${built}.result == 'success' }}`);
    }
  });

  // The images need the signed agent, and `macos-26` machines are often not to be had.
  test("[TC-PDDESKTOP-070] signs the agent on an Intel Mac, behind the same protected environment", () => {
    const text = readFileSync(repositoryFile(".github/workflows/agent-binaries.yml"), "utf8");
    const prepare = (YAML.parse(text) as { jobs: Record<string, { "runs-on": string; environment: string; steps: { run?: string; env?: Record<string, string> }[] }> }).jobs.prepare!;
    expect(prepare["runs-on"]).toBe("${{ inputs.signed && 'macos-15-intel' || 'ubuntu-24.04' }}");
    expect(prepare.environment).toBe("${{ inputs.signed && 'desktop-signing' || 'desktop-build' }}");
    const signing = prepare.steps.filter(step => JSON.stringify(step.env ?? {}).includes("secrets."));
    expect(signing.map(step => step.run)).toEqual(['bun tools/agent-artifacts.mjs --signed --output "$RUNNER_TEMP/agent-release/agent"']);
    const release = (YAML.parse(workflow) as { jobs: Record<string, { needs?: string | string[] }> }).jobs;
    expect(release.build!.needs).toEqual(["verify", "agent"]);
  });

  // One entry of a matrix that never gets a machine fails the matrix, and everything that needs it
  // is skipped: a missing Apple Silicon machine used to hide the checks of the other installers.
  test("[TC-PDDESKTOP-069] a missing Apple Silicon machine leaves the other installers checked", () => {
    type Job = { needs?: string; steps: unknown[]; strategy: { matrix: { include: { runner: string; artifact: string }[] } } };
    const jobs = (YAML.parse(desktopWorkflow) as { jobs: Record<string, Job> }).jobs;
    const machines = (name: string) => jobs[name]!.strategy.matrix.include.map(entry => `${entry.runner} ${entry.artifact}`);
    expect(machines("package")).toEqual(["macos-15-intel macos-intel", "windows-2025 windows-x64", "ubuntu-24.04 linux-x64"]);
    expect(machines("package-apple-silicon")).toEqual(["macos-26 macos-apple-silicon"]);
    expect(machines("verify-macos")).toEqual(["macos-15-intel macos-intel"]);
    expect(machines("verify-apple-silicon")).toEqual(["macos-26 macos-apple-silicon"]);
    expect(machines("verify-platforms")).toEqual(["windows-2025 windows-x64", "ubuntu-24.04 linux-x64"]);
    // Apart, but built and checked the same way.
    expect(jobs["package-apple-silicon"]!.steps).toEqual(jobs.package!.steps);
    expect(jobs["verify-apple-silicon"]!.steps).toEqual(jobs["verify-macos"]!.steps);
    expect(["package", "verify-macos", "verify-platforms"].map(name => jobs[name]!.needs)).toEqual(["agent", "package", "package"]);
    // The release still waits for the whole of desktop.yml.
    const release = (YAML.parse(workflow) as { jobs: Record<string, { needs?: string[] }> }).jobs;
    expect(release.publish!.needs).toContain("desktop");
  });
});
