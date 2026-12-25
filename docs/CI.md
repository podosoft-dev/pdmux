# CI and release workflows

What each GitHub Actions workflow proves, where its time goes, and the rules that keep it fast.
**A workflow or step that takes about ten minutes or more is a defect to measure and fix, not a wait
to accept** — but a speed-up must never drop something the release proves.

## 1. Workflows

| Workflow | Trigger | Runners | What it proves |
|---|---|---|---|
| `ci.yml` | push to `main`, every pull request (superseded runs cancelled) | Linux plus the native terminal matrix when required | build, lint, unit tests, the whole Go suite, the web app's component suites in a browser, migrations, database recovery, native migration images, agent version bump, reproducible agent binaries against the committed `SHA256SUMS`. The checks run side by side, and `verify` is their verdict ([Checks side by side](#checks-side-by-side-2026-12-24)) |
| `native-terminal.yml` | called by `ci.yml` and `desktop.yml` | Linux, macOS, Windows | real PTYs and persistent sessions without installer packaging |
| `readiness.yml` | pull request, manual | `ubuntu-24.04` | the production runtime with a real agent on SQLite and PostgreSQL |
| `desktop.yml` | explicit manual run or called by `release.yml` | one shared agent job, four native installer runners, four clean verification runners (Apple Silicon in jobs of its own) | installers for macOS Intel and Apple Silicon, Windows x64, Linux x64, verified on fresh machines |
| `release.yml` | `vX.Y.Z` tag, manual rebuild of an existing tag | Linux amd64 and arm64, plus `desktop.yml` | verified multi-architecture images, signed installers, agent binaries, checksums, the GitHub release |
| `macos-update-probe.yml` | explicit manual run | `macos-26` | self-signed update and relaunch between two disposable app versions |

All jobs use GitHub-hosted standard runners. They are free and unmetered for a public repository,
so the cost that matters is wall time and the plan's concurrent-job limit, which is smaller for macOS.
Do not move these workflows to self-hosted runners: on a public repository a pull request from a
fork would run its code on that machine.

### Testing on your own Mac without exposing it

Apple Silicon machines are sometimes not to be had: the job waits, then GitHub cancels it before a
step has run. A maintainer who owns a Mac can get the same evidence from it, as long as nothing in
this repository can reach that machine:

- **Register the runner for private repositories only.** Keep "allow public repositories" off for its
  runner group, register none on this repository, and never write its labels into these workflows.
- **Start the test from a private repository**, with a manual workflow that takes a branch and a commit.
  Fetch the branch from this repository and refuse unless its tip is that commit. A hash alone is not
  enough: a fork's commit can be fetched from here by its hash.
- **Read the commands from this repository's workflow at that commit** instead of copying them, so the
  two cannot drift apart. The names of the steps in `native-terminal.yml`, `ios.yml` and `desktop.yml`
  are what such a workflow looks up.
- **Use a fresh virtual machine for every job**, without access to the local network or to the Mac
  itself, and give the job no secret. The macOS installer check starts the packaged application, so it
  refuses any machine but GitHub's unless the workflow sets `PDMUX_DISPOSABLE_VM=1` and macOS reports that
  it runs in a virtual machine. Set it only where the machine is deleted after the job.

Such a result may stand in only for a check that never started, on exactly the same commit, and only
for unsigned tests. A check that ran and failed has failed. Signing, notarization and the published
installers stay on GitHub's machines.

### Source validation and installer packaging

A commit, push, merge, or pull request does not request installer packaging or a release.
Ordinary CI builds application code and tests contracts and runtime behavior on every pull request.
It does not create desktop installers or disposable update applications. Agent compilation and
container image checks remain source validation; their results are not published as releases.

### When to run the native terminal matrix

The native terminal checks exercise the host agent on Linux, macOS and Windows. They also cover
browser sessions on remote hosts. Every push to `main` and every desktop validation runs all three.
A push to `main` whose commit and tree already passed in a pull request's run skips the matrix with the other
checks ([Checks side by side](#checks-side-by-side-2026-12-24)); any doubt runs it.
On a pull request, `native-inputs` compares the checked-out merge with its base after verifying both
parents against the event. It omits the matrix only when all changed paths belong to the explicit
list in `ci.yml` (web source and tests, the API, selected TypeScript packages, documentation, tests
and selected dependency metadata). Both sides of a rename count. Agent code, the wire protocol,
desktop code, workflow files, unknown paths or an inconclusive comparison keep all three checks.
A cancelled job is never evidence that the inputs were unchanged.

### Server images and desktop installers

After a tag, publishing the web and API images requires `verify`, the canonical signed agent
and both architecture builds. Installer builds and their clean-machine checks can finish later.
The signed agent still requires macOS even when its published files can be reused; it is signed on an
Intel machine, because Apple Silicon ones are often not to be had. The final
GitHub Release waits for both the images and desktop artifacts. Retry missing artifacts on the
same tag. Never move a tag whose images may already be in service.

Installer creation and clean-machine installation checks run through `release.yml` or an explicit
manual dispatch of `desktop.yml`. The self-signed update probe is also manual only. A manual
validation run uploads temporary Actions artifacts, while a release requires its own tag and
publication workflow. Version changes, release publication, and deployment each require a separate
explicit request; a commit/push/merge request authorizes none of them.

The trigger boundary is checked by `[TC-PDDESKTOP-009]` and `[TC-PDDESKTOP-068]`. Native terminal tests share one reusable
workflow between normal CI and release packaging, so removing automatic installer jobs does not
remove Windows, macOS, or Linux terminal coverage. The timing tables below describe the earlier
configuration, when pull requests still triggered packaging.

### Complete issue work

Read the issue's reproduction steps and acceptance criteria before changing code. When a fix fully
resolves an issue, link it with `Fixes #<number>` in the commit body or pull request description
using [GitHub's closing keywords](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue);
use `owner/repo#<number>` for an issue in another repository. Do not use closing keywords for partial
fixes or unrelated changes.

After the fix reaches the default branch and its relevant tests and CI pass, read the issue state
on GitHub. Do not assume a successful push or merge closed it. If it remains open and every acceptance
criterion is satisfied, close it as completed and read back both its closed state and closing time.
Do not rewrite published history just to add a closing keyword. Leave an issue open when a concrete
acceptance check is still pending, and record that check. Report the issue link, actual state and
verification evidence when handing off the work. Issue cleanup does not authorize a version change,
release, installer build or deployment.

### How a batch lands on `main`

A batch of several features reaches `main` as one commit per feature. The working commits stay on
a branch; before it goes up, contiguous commits are squashed in the order they were integrated, and
a follow-up that landed after another feature stays its own `fix` or `test` commit, so nothing is
reordered. The squashed tree must equal the tree that was tested (`git diff` between the two is
empty). Each squashed commit gets a new message: an imperative subject of at most 50 characters, a
body of one to three sentences on what changes for a user or an operator, and `Refs #<number>` for
the issues it works on. The branch goes up with a pull request so that `ci.yml` and `readiness.yml`
run on it, and the commit CI passed is then fast-forwarded to `main` unchanged
(`git push origin <sha>:main`), so the tested commit is the published one. The merge buttons are
not used: they rewrite the commit and its author. A change of one commit takes the same way: the
check before a push runs only what a change can break, and CI on the pull request runs the rest.

### Remove branches after merging

Once a temporary branch is integrated into `main`, remove both its local branch and its remote
branch, then prune stale remote-tracking references. Fetch the latest remote state first and check
worktrees, active work and open pull requests. Keep the default branch, protected branches and
unmerged work. Ancestry checks alone miss rebased commits: compare patch IDs, and review the actual
merged changes when a squash or conflict resolution changes those IDs. Verify the remote tip again
and use a lease tied to the reviewed SHA when deleting it, so a concurrent push is preserved.
Branch cleanup does not create a release or request installer packaging.

## 2. Measurements before the October 2026 speed-up

Durations are minutes from run creation to completion, from successful runs up to 2026-10-16.
Queue time was under 0.3 minutes for every job, so the time is spent running, not waiting.

| Workflow | Median | Range | Sample |
|---|---:|---:|---|
| `release.yml` | 12.5 | 11.6–14.4 | v0.12.3 to v0.15.0 (5 runs) |
| `desktop.yml` (pull request, manual) | 10.6 | 5.5–24.1 | 12 runs; 19.4 and 24.1 include a re-run of a failed macOS Intel job |
| `macos-package-probe.yml` (removed) | 8.3 | 6.1–9.9 | 9 runs |
| `ci.yml` | 2.9 | up to 4.8 | 60 runs |
| `readiness.yml` | 2.8 | | |

The release's critical path was verify, then the macOS Intel installer, then its clean-runner
verification, then publish (run 38870969328, minutes after creation: verify 0.1–1.3, macOS Intel
package 1.4–7.5, macOS Intel verification 7.6–10.7, publish 10.7–12.5). The image builds finished
by minute 8 and were never the long pole. Medians over the five releases:

| Job | Minutes | Largest steps |
|---|---:|---|
| macOS Intel package | 6.1 | services and host agent 2.1, of which the four agent cross-compiles took 1.2 with no Go cache; signed packaging 2.0; Go toolchain download 0.6; artifact upload 0.3 |
| macOS Intel verification | 2.9 | DMG and ZIP verification with two runtime launches 1.6; `bun ci` 0.4; download 0.3 |
| publish | 1.8 | a second agent build without a Go cache 0.8; release upload 0.3 |
| verify | 1.1 | lint 0.4; unit tests 0.2. Installers waited for it although only publish uses its result |
| image builds | 5.7 (amd64), 4.9 (arm64) | API image 3.1 and web image 2.0 on amd64 |

In pull-request `desktop.yml` runs the macOS Intel package job had a median of 7.4 minutes
(services and host agent 2.5, packaging 2.4, Go setup 0.8). Every installer runner installed Go and
cross-compiled the same four agent binaries.

Both macOS Intel re-runs were flakes on that slow runner, and each re-run added 9 to 13 minutes. One
was a unit test that compiles a full TypeScript program: it takes 1.3–3.1 seconds there and once took
5.3, past `bun test`'s 5-second default. The other was `dmgbuild` failing to detach its disk image
("Resource busy").

`macos-package-probe.yml` ran the same `--ci-probe` packaging and `--runtime` verification as the
macOS legs of `desktop.yml`. Its path filter was a subset of `desktop.yml`'s, so it always ran beside
it on the same commit and added four macOS jobs (about 14 runner minutes) to each such pull request.

## 3. Changes

1. **The agent is built once.** The `agent` job of `desktop.yml` runs `bun run build:agent` on Linux
   with the same `actions/setup-go` version and inputs as the `ci` agent job, so it restores the Go
   cache that `ci` saves on `main`. It hands the result to every installer runner as an
   `agent-binaries` tar archive, which keeps the executables' file modes. Installer runners no longer
   install Go.
2. **The release attaches those bytes.** `publish` (since 2026-10-27, `publish-images` for the image check) restores the same archive, checks it with
   `sha256sum -c SHA256SUMS`, and keeps comparing it with the binaries inside both web images. It no
   longer installs Go or builds the agent a second time.
3. **Installers start beside verify.** In `release.yml` the `desktop` job no longer needs `verify`.
   `publish` still needs `verify`, `build` and `desktop`, so nothing is published unverified, and the
   signing step still refuses any ref that is not the running `vX.Y.Z` tag.
4. **The duplicate macOS probe is gone.** `macos-package-probe.yml` was removed. Run `desktop.yml` by
   hand with `signed` off for the same check on a branch.
5. **Installer artifacts are uploaded without compression.** DMG, ZIP, NSIS, AppImage, Debian
   packages and blockmaps are already compressed, so `compression-level: 0` only saves time.
6. **Installer packaging is explicit.** Since 2026-10-19, `desktop.yml` has no pull-request or push
   trigger. Release calls and requested manual runs retain the full installer verification. Ordinary
   CI calls `native-terminal.yml` for native source tests without producing installers.
7. **The TypeScript-compiling desktop test has a 30-second timeout.** The `dmgbuild` detach failure
   is not addressed; re-run the failed job when it happens.

What the release proves is unchanged: the same 22 assets (four agent binaries, `SHA256SUMS`,
`manifest.json`, 15 desktop files and `DESKTOP-SHA256SUMS`), stable-identity macOS signing on the
tag, clean-runner verification of every installer against the committed agent `SHA256SUMS`, both
image digests joined into one tag, and agent bytes identical across both images and the release
assets. One link is stronger: the release assets are now the exact bytes the installers embed.

## 4. Effect

| Workflow | Before (median) | After (measured) | Notes |
|---|---:|---:|---|
| `release.yml` | 12.5 | 9.2 | critical path: agent 0.3, macOS Intel package 4.9, its verification 2.7, publish 0.9 |
| `desktop.yml` (pull request, manual) | 10.6 (10.9 on the same day) | 8.2 | critical path: agent 0.3, macOS Intel package 5.5, its verification 2.0 |
| `macos-package-probe.yml` | 8.3 | removed | the same checks run in `desktop.yml` |

`desktop.yml` was measured on 2026-10-16 with manual unsigned runs started one after the other on the
same day: the `ci-speed` branch took 8.2 minutes (run 38899116172: agent 0.3, macOS Intel package 5.5,
Windows 3.5, Linux 2.9, Apple Silicon 1.9, verification 1.1–2.2), and `main` before the change took
10.9 minutes (run 38900062507: macOS Intel package 7.3, Windows 4.9, Apple Silicon 3.9, Linux 3.8,
verification 1.2–3.2).

`release.yml` was measured on the first tagged release after the change, v0.16.0 on 2026-10-16
(run 38905079032), at 9.2 minutes against the 12.5-minute median before it. Durations and finishing
times are in minutes, the latter counted from the run's creation:

| Job | Minutes | Finished at |
|---|---:|---:|
| verify | 1.5 | 1.6 |
| desktop agent | 0.3 | 0.4 |
| installers: macOS Intel, Linux, Windows, Apple Silicon | 4.9, 3.4, 3.2, 2.2 | 5.4 |
| image builds: amd64, arm64 | 6.3, 4.4 | 8.0 |
| clean-runner verification: macOS Intel, Windows, Apple Silicon, Linux | 2.7, 1.9, 1.8, 1.1 | 8.2 |
| publish | 0.9 | 9.2 |

The installers started beside verify, as intended. Every verification job needs the whole installer
matrix, so all four start when the macOS Intel package finishes. The critical path is still that
package, its verification and publish, but the image path (verify, then the amd64 image build) now
finishes at minute 8.0, only 0.2 minutes earlier. Shortening the installers alone no longer makes the
release faster: the next speed-up has to shorten both the macOS Intel path and the amd64 image build.

## 5. Keeping it fast

- **Measure before changing.** `gh run list --workflow <file> --json databaseId,createdAt,updatedAt`
  gives run durations, `gh run view <id> --json jobs` gives job and step start and end times, and
  `gh run view <id> --job <job-id> --log` timestamps every line inside a step. Work on the critical
  path first; shortening a job that finishes early changes nothing.
- **Build platform-independent outputs once** and hand them on as an artifact. Use a tar archive
  when file modes matter, and a relative download path when Windows runners extract it.
- **Reuse cache keys instead of adding new ones.** The repository's Actions cache holds about 7 GB
  of its 10 GB limit, mostly image build layers. A new key family evicts older entries.
- **A change is not a release.** `tools/affected-tests.mjs` picks the tests a change can break for the local loop, but CI and the release still run everything: `verify`, the agent jobs and the full release proof do not use it.
- **One workflow per proof.** Do not run the same steps twice on the same commit under two names.
- **Pull-request workflows cancel superseded runs.** A workflow that `release.yml` calls must never
  be cancellable from outside its own run.
- **Keep slow assertions out of unit tests.** A unit test that takes seconds on an idle machine
  passes the 5-second default timeout (Vitest and `bun test` alike) on a loaded runner and fails
  there. In `apps/web/test/backend-proxy-download.test.ts`, a deep `toEqual` over a 1 MiB
  body walked every byte: 2.1 seconds on an idle machine and more than 7 under load. It failed
  `main`'s CI twice (runs 38870025855 and 38870813688) and stopped the first v0.16.0 tag push at the
  local preflight. A length check and `Buffer.equals` take 29 ms and still fail on one changed byte.
  Compare large binary values as bytes, not with a deep equal.
- **Never trade a release proof for time**: signing, clean-runner verification, checksums, image and
  asset equality, the asset list, and the `verify` gate before `publish`.

## Checks side by side (2026-12-24)

Until this date one job, `verify`, ran nearly every check in a row, and `component screens` ran every browser suite
on one machine. Run 51602416829, a pull request that changed one test:

| Job | Minutes | Largest steps |
|---|---:|---|
| `verify` | 17.1 | API unit tests 10.8 (6,781 tests in 586 files, one process), migration upgrade 2.5, web unit tests 1.6, lint 1.1, package `ui` 0.5, app builds 0.4, release workflow 0.4, package `core` 0.3 |
| `component screens` | 12.8 | `workflow-groups-ui` 12.2 with two other suites beside it (591 of 1,230 tests) |
| `agent binaries` | 3.3 | `go vet` for every release target 1.8, build 1.1 |
| migration images | 2.1 | the API image 1.2 |

Runners came within ten seconds. The whole Go suite ran in no job at all: only the hook's long form and the few
native terminal tests covered it.

| Job | What it runs | Minutes |
|---|---|---:|
| `API unit tests (1)` to `(4)` | the API's test files, divided by `bun test --shard` | 2.3 to 3.9 |
| `lint and unit tests` | lint of everything, the unit tests of every other workspace | 4.0 |
| `app builds and repository checks` | app builds, production smoke, release workflow, generated artifacts, audit, tools tests | 1.8 |
| `migrations and recovery` | migration upgrades, database and Redis outage recovery | 2.7 |
| `agent go suite` | `go build`, `go vet` and `go test` over the whole agent (**new**) | 5.4 |
| `component screens (1)` to `(3)` | the browser suites, divided by `tools/test-web-ui.mjs --shard` | 5.3 to 5.6 |
| `agent binaries`, migration images, `agent version bump` | as before | up to 3.4 |
| `verify` | the verdict on all of these but `agent binaries` and `agent version bump` | 0.1 |

Measured on run 51629387211: 5 min 48 s from start to `verify`, 17 minutes before. Tests before and after: API 6,781 and
6,782 (one new test), browser 1,244 and 1,244. The next two pull requests took 6.1 and 6.7 minutes.

- **Nothing is lost between two shards.** The number of shards is the length of the list in the matrix
  (`strategy.job-total`), so adding a number is all it takes to add one. `tools/ci-workflow.test.mjs` lets `bun` divide the
  names of the real test files and expects each once; `apps/web/test/component-suites.test.ts` does it for the browser
  suites. A suite that is more than one machine's share is cut with Playwright's own `--shard`; the others stay whole.
- **`verify` cannot pass over a part.** It runs whatever happened to the others and fails for one that failed, was
  cancelled, was skipped, or is missing from its `needs`. A new job has to be in them, or in the short list in
  `tools/ci-parts.mjs` with the reason. The two agent jobs are on that list because a pull request that leaves
  the agent's version to a person fails exactly these two; the native terminal matrix, because there is not
  always an Apple Silicon machine.
- **`main` does not repeat a pull request's run.** A tested commit is pushed to `main` unchanged, so the job
  `already tested` looks for a pull request run of `ci.yml` that passed on this commit. Such a run tests the commit
  merged into its base, so `verify` leaves an artifact named after the tree it saw, and only the same tree counts. A run of
  a pull request into another branch leaves none. Then the parts, the agent binaries and the native terminal matrix are skipped. `agent version bump` always runs. Any doubt runs everything: no run, another tree, a record older than 14 days, a forced push, an API error.
- **Nor does `main` wait a second time for an Apple Silicon machine.** When the pull request's run lacks only the job
  `Native terminal (macos-26)`, because no machine took it (still queued, or cancelled, with no step in any attempt),
  and every other job succeeded, `main` skips the same checks. Its run then carries a warning and says in its summary that it did not
  test Apple Silicon. Every release does, through `desktop.yml`. A job that ran one step, or an answer that cannot be read, runs everything.
- **A draft pull request leaves out the two agent jobs.** A change that waits for a person to raise the agent version
  stays a draft, so it is not red for that. `ready_for_review` starts a new run with both. A draft's run records no
  tree, so `main` skips nothing on its word. Whoever moves `main` marks the pull request ready first and does not
  count a run in which one of the two was skipped. `go vet` for every release target is a step of `agent binaries`,
  so a draft does not get it.
- **A push that changes what a cache is made from runs everything too**: `bun.lock`, the Go module files, the API's
  Dockerfile, `ci.yml`, and `tools/ci-parts.mjs`, which decides this. Pull requests can read only their own caches and those of `main`, so `main` has to save them.
  The layers of the migration image are saved on `main` only: on 2026-12-24 a pull request waited 16 minutes for one to be taken.
- **Go's cache has one writer.** All jobs with `cache-dependency-path: agent/go.sum` share one key, and the first to finish
  saves it. The jobs that need Go for a moment set `cache: false`, so that they do not save a nearly empty one.
- **Twenty jobs run at once** on this plan, five of them macOS. One pull request now takes nearly all of
  them for a few minutes; a second one waits for some. Look at the queue time before adding a shard.

## Local preflight

**`tools/preflight.sh --changed`** is what the `pre-push` hook runs (`tools/changed-checks.mjs`). It compares with the
merge base of `origin/main` (`--base <rev>` for another), asks `tools/affected-tests.mjs` what the change can break and runs
what of it takes minutes, not more:

- always the generalization audit and the tools tests; the generated artifacts when their input changed;
- lint of the changed workspaces and of those that depend on them;
- their unit tests. A workspace with more than 120 test files (the API, the web app) runs the 40 nearest to the change,
  counted in imports, without the nine API files that take 9 to 47 seconds each unless they changed themselves. Of the
  API every test file within two imports of a changed file runs, however many: farther ones only fill up to 40. Those
  run in four processes, with their temporary files in `/dev/shm` where that has a gigabyte of room and files in it can
  be executed (a container often mounts it `noexec`), otherwise on the disk. The folder's name holds the PID of the check. A check
  that is interrupted ends what it started and removes its folder; one that was killed leaves it to the next check;
- for any change, the unit tests that walk a folder (`readdirSync`, a glob, `git ls-files`), in every workspace. They
  import nothing of what they read, and which folder that is is not guessed. The slow ones, here and among the
  nearest, are left to CI and named;
- the Go packages that import the change. `internal/agent` takes minutes, so of it only the tests of the changed files run;
- the gates that take under a minute on a hosted runner (`seconds` in `tools/affected-tests.rules.json`).

What it leaves out it names, with the CI job that runs it. When the chooser widens a category to everything, none of that
category runs here, apart from the unit tests that walk the tree. When the chooser fails, the check fails. It never says that everything passed.
`--list` prints the choice and runs nothing.

The hook ran nearly all of CI's checks until 2026-12-24, because three pushes in a row had failed on `main` for a
workspace nobody had tested. That took over twenty minutes for each push, and CI then took the same checks again. What keeps such
a change off `main` now is CI on the pull request, which runs everything before `main` moves; the hook is the early answer.

Two imports reach far from a file that much is built on: of the last 15 commits of `main` (2026-12-25), nine that
changed the API's shared code chose 130 to 330 of its 613 test files. The largest, 331 files, took 759 s in one process
on a disk, 337 s in four, and 122 s in four with the temporary files in memory (peak 1.6 GB for all of them together).

Measured before that rule, on six commits of `main` with nothing else running (8 CPUs, the builds included, Go's cache warm):

| Commit | Files | What ran besides the audit, the tools tests and the package builds | Seconds |
|---|---:|---|---:|
| `f059dee34` one API test | 1 | API lint, 2 test files | 61 |
| `c3a624639` a terminal fix | 3 | web lint, 4 test files, production smoke | 80 |
| `83e1ab77d` an agent fix | 4 | API and web lint, 2 test files, 13 Go packages, production smoke | 163 |
| `a70feac0c` a feature through `core`, API and web | 19 | 7 lints, 40 API and 40 web test files, 4 whole suites, production smoke, both recoveries | 193 |
| `1894ff17c` a fix through API and web | 13 | 3 lints, 40 API and 40 web test files, 1 whole suite, a Go package, production smoke, both recoveries | 207 |
| `978560f73` a contract change (widened) | 102 | every lint, generated artifacts; no tests | 97 |

**`tools/preflight.sh`** without an argument runs everything, as before, and a release uses it: build packages, build
apps, web production smoke, lint, unit tests, release workflow, migration upgrade compatibility,
database outage recovery, redis outage recovery, generated artifacts, generalization audit, agent
version bump, agent go suite, and the step below. `--quick` skips the last two.

**Agent go vet per release target** (`tools/vet-agent-targets.sh`). `go vet ./...` covers the runner's
target only, and on 2026-12-14 a test file calling `syscall.Mkfifo` vetted clean on Linux and failed
`GOOS=windows go vet`. The script vets every target that `tools/build-agent-binaries.mjs` releases,
read from that script (`--targets`), so the two lists cannot drift. Preflight runs it after the go
suite, and `ci.yml`'s `agent-binaries` job runs it after `bun run build:agent`, where every target
has just been compiled. Its CI time is not measured yet: read it from that step on the first run
after it lands (`gh run view <id> --json jobs`). Measured locally on an
8-CPU Linux machine, on top of the go suite: about 3 s with nothing changed, 10 s after a change in
`internal/activity`, 20 s after a change in `internal/protocol`, and about 97 s once on a machine
whose Go cache has none of the other four targets yet.

## Component suites in a browser (2026-12-19)

The folders `apps/web/test/*-ui` mount the web app's components in Chromium with a made-up server behind them:
positions, contrast, touch and the words in both languages. Until this date they ran only by hand. The
job `component screens` of `ci.yml` runs every one of them with `bun tools/test-web-ui.mjs --jobs 3`, since 2026-12-24 on three machines;
`bun tools/test-web-ui.mjs page-hints-ui` runs one. The script finds the folders by itself, so a new one
needs no line in the workflow, and `apps/web/test/component-suites.test.ts` fails for a folder that brings
no config or shares a port.

| Suite | Tests | Alone, 8 CPUs (s) | Three at a time, 4 CPUs (s) |
|---|---:|---:|---:|
| `workflow-groups-ui` | 258 | built: 193 | 317 |
| `page-hints-ui` | 83 | 285, built: 108 | 143 |
| `session-notes-ui` | 67 | 170, built: 86 | 105 |
| `file-transfers-ui` | 27 | 55 | 78 |
| `file-copy-ui` | 36 | 47 | 78 |
| `human-input-ui` | 22 | 39 | 54 |
| `select-names-ui` | 22 | 32 | 33 |
| `admin-hints-ui` | 10 | 30 | 48 |
| `info-hints-ui` | 20 | 29 | 34 |
| `notify-body-ui` | 5 | 7 | 14 |
| **all** | 550 | 888 one after another, only the first built | **318** |

Measured on a development machine, the last column with the run held to four CPUs as on a hosted runner. With
about 50 seconds to check out, install, build the packages and fetch Chromium, the job should take about
six minutes. `verify` takes nine to ten, so CI takes no longer than before. The numbers of the first
real run belong here.

- **The three long suites are served built** (`apps/web/test/built-server.ts`): the development server
  hands a page over module by module for every test. The two "built" times were taken with a second suite beside them.
  `file-copy-ui` and `file-transfers-ui` answer requests from their development server, so they keep it.
- **No cache key was added.** The apt packages come from the cache `readiness.yml` fills; installing them
  and fetching the browser takes 24 seconds there, and the repository is at its 10 GB of Actions cache.

## Images do not wait for the installers (2026-10-27)

`release.yml` publishes in two jobs. `publish-images` needs only `verify`, `agent` and `build`: it
joins both architecture digests into the `vX.Y.Z` tag and checks that both web images carry the
agent bytes of the canonical archive. `publish` needs `publish-images` and `desktop` and attaches
the agent binaries and installers to the GitHub release. The release itself still appears only after
every installer is signed and verified on a clean runner; only the server images, which do not depend
on the installers, are tagged earlier.

v0.17.23 (run 40487538517) showed the wait this removes: both images were built by 10:24 UTC, but the
tag and the release waited for macOS Intel packaging (10:21–10:30) and its verification (10:30–10:34),
so the rollout could not start until 10:35. With the split, `podo deploy plan` can run about ten
minutes after the tag push.

If the desktop half fails after the images are tagged, fix it and rerun on the same commit. Moving the
tag to a new commit would retag images that may already be deployed; deployments pin digests, but the
tag would stop naming what is serving.

## Developer ID signing transition

From 0.17.1, `release.yml` calls `agent-binaries.yml` once beside its verify job. That protected macOS
job verifies a reproducible source build, reuses a previously published signed agent release when
available, or signs/notarizes a new agent version. It supplies the same `agent-binaries` archive to
both image architectures and to `desktop.yml` through its optional `agent_artifact` input. Standalone
and PR desktop runs prepare their own artifact; PRs stay unsigned/disposable and receive no Apple
credentials. Docker's `AGENT_ARTIFACTS_BASE` defaults to its reproducible source stage; releases
explicitly select the `pdmux-agent-artifacts` named build context instead.

The committed unsigned hashes remain the source verification gate. Clean installer checks use the
canonical distribution hashes and additionally verify the Darwin certificate, hardened runtime,
secure timestamps and notarization tickets. Both web images, API manifests, all installers and
GitHub downloads must describe identical distribution bytes. The current release has 23 assets,
including the fifth agent binary for Windows; the earlier 22-asset measurements predate that target. The
publish dependency on every verify/build/desktop gate remains intact.

The 9.2-minute release and 8.2-minute validation measurements above predate notarization. Do not
report them as timings for this path. Record the first protected workflow's per-step durations after
it runs, including agent reuse, Apple submission waits, app notarization and DMG finalization.
Local signing measurements and any unrun native CI checks are recorded separately in the private
workspace operations record.

**Clean-runner verification on releases.** From 0.17.1 a release passes `agent_artifact`, so the
`agent` job of `desktop.yml` is skipped and `package` runs through its own `!cancelled()` condition.
GitHub's implicit `success()` checks every ancestor, not only `needs`, so `verify-macos` and
`verify-platforms` were skipped on every release from 0.17.1 to 0.17.5. They now state
`!cancelled() && needs.<their package job>.result == 'success'`. A replay of the job graph with echo steps in
place of the real work (run 39229613862) skipped both under the old conditions and ran both under the
new ones. The release's critical path grows again by the macOS Intel verification (2.7 minutes on
v0.16.0, before notarization).

**Apple Silicon apart.** The four installers were one matrix. When no Apple Silicon machine came, its
entry was cancelled, the matrix counted as failed, and the checks of the three finished installers were
skipped too. `package-apple-silicon` and `verify-apple-silicon` now run the same steps in jobs of their
own (`[TC-PDDESKTOP-069]`). A release still needs all four.

**Stapler retries.** Apple's ticket lookup loses its connection (`NSURLErrorDomain -1005`) for
minutes at a time: on 2026-10-19 the 0.17.5 macOS Intel DMG exhausted six `stapler validate` tries
20 seconds apart, and the published-release check failed once. `staplerWithRetry` in
`tools/apple-signing.mjs` now waits 20, 30, 45, 60, 90, 120 and 120 seconds (about eight minutes)
while signing, and retries exit codes 65 and 68, the `-1005` connection loss and a lookup that
times out. `tools/verify-macos-desktop.mjs` retries each `stapler validate` after 15 and 30 seconds,
inside the published-release check's three full attempts, which keeps that job under its 20-minute
timeout.

### Signed release measurement on 2026-10-20

The v0.17.7 release (run 39404744352) exposed a separate retry boundary: electron-builder's
application notarization failed while stapling after a CloudKit connection loss (`-1005`, exit 68).
The custom `staplerWithRetry` helper covers later DMG finalization and package verification; it
does not wrap electron-builder's internal application stapling. Re-running failed jobs retained
the same source tag and canonical signed agent archive and reused successful image/platform jobs.

**App stapling now uses the same retries (2026-10-23).** The v0.17.10 release failed twice at that
boundary on macOS Intel (stapler 68, `-1005`, about 2.5 minutes into packaging; re-running only the
failed job hit it again). Two changes:

- Release packaging sets `mac.notarize: false` and points electron-builder's `afterSign` hook at
  `tools/notarize-macos-app.mjs`. The hook archives the signed app, submits it with `notarytool`,
  then staples and validates it through `staplerWithRetry`, at the same point in the build, so the
  DMG and ZIP are still made from the stapled app.
- `macos-15-intel` loses stapler's HTTP/3 (UDP 443) connection to Apple's CloudKit ticket service
  ([actions/runner-images#14924](https://github.com/actions/runner-images/issues/14924)). The signed
  Intel packaging and verification jobs drop outbound UDP 443 with `pfctl` first, so the lookup
  falls back to TCP. Both still end with `stapler validate`.

⚠ A rebuild of an existing tag (`workflow_dispatch` with `releaseTag`) checks out that tag's tools,
and production signing refuses any ref other than the tag. A tag made before these changes cannot
pick them up; it needs a new version.

| Job or step | First attempt | Successful Intel retry |
|---|---:|---:|
| Canonical agent preparation | 178 s | reused |
| Image build and verification, amd64 / arm64 | 214 / 243 s | reused |
| Linux / Windows / Apple Silicon packaging | 220 / 207 / 330 s | reused |
| Intel installer job | 218 s, failed | 616 s |
| Intel shared packages / embedded services | | 38 / 93 s |
| Intel desktop tests / update shutdown | | 19 / 26 s |
| Intel signing, notarization and finalization | | 385 s |
| Developer ID update fixture preparation | 358 s | reused |

The retry's DMG submission took 81 seconds to be accepted. Ticket validation then recovered from
two further connection losses after 20- and 30-second waits. Record external signing waits and
reruns separately from compilation and clean installation checks. These signed measurements
are not a like-for-like comparison with the earlier unsigned 9.2-minute baseline, and shortening
them must preserve notarization, update installation and clean-runner verification.

### Signed release measurement for v0.17.8

The v0.17.8 release ([run 39425601832](https://github.com/podosoft-dev/pdmux/actions/runs/39425601832))
keeps canonical agent preparation shared across images and installers. Its completed build jobs
measured as follows; installer verification and publication are separate gates.

| Job or step | Duration |
|---|---:|
| Canonical agent preparation, including Developer ID signing | 165 s |
| Image build and verification, amd64 / arm64 | 262 / 200 s |
| Linux / Windows / Apple Silicon packaging | 142 / 214 / 290 s |
| Intel installer job | 467 s |
| Intel shared packages / embedded services | 23 / 52 s |
| Intel desktop tests / update shutdown | 14 / 27 s |
| Intel signing, notarization and finalization | 305 s |
| Developer ID update fixture preparation / installation probe | 319 / 55 s |

The Intel job took 149 seconds less than the successful v0.17.7 retry (616 seconds), while its
signing step took 80 seconds less (385 seconds previously). These are observed timings, not a
controlled comparison or a claim that the session changes accelerated signing. Intel packaging
remained the build critical path. The existing single agent archive and parallel image/platform
jobs avoid repeating their work; the release retains the clean installer checks and the update
installation proof rather than publishing early to shorten the wait.

The complete workflow finished in 16 minutes 42 seconds (12:51:50–13:08:32 UTC) without a rerun.
Clean Linux / Windows / Apple Silicon / Intel installer verification took 72 / 149 / 116 / 279
seconds; publication took 68 seconds. The Intel path, including its clean verification, remained
critical. DMG notarization was accepted in 92 seconds during finalization. These figures include
all signing and installation checks, unlike the historical unsigned baseline.

Intel clean verification recovered from two CloudKit connection losses (`-1005`, exit 68), each
on its next ticket validation after a 15-second wait. Keeping these retries inside verification
preserved the successful 467-second package job and avoided re-running it, unlike the separate
application-stapling failure in v0.17.7. The checks themselves were retained.
