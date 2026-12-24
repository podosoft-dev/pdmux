# tests

End-to-end tests for this app, run with [`@playwright/test`](https://playwright.dev):

```bash
bun run test:e2e         # all specs (api + ui)
bun run test:e2e:api     # backend endpoints (request-only)
bun run test:e2e:ui      # pages (chromium)
bun run test:e2e:report  # open the HTML report
```

The suite runs against a live stack (web on `E2E_BASE_URL`, proxying `/api/*` to
the API). With the recommended containerized loop, start `podo dev watch` and run:

```bash
E2E_BASE_URL=http://pdmux.localhost bun run test:e2e
```

The default `http://localhost:5001` is for the alternative `bun run dev`
host-process loop. Files ending in `*.api.spec.ts` run in the request-only `api`
project; `*.ui.spec.ts` run in the chromium `ui` project; `*.mobile.spec.ts` run
in the `ui-mobile` project (Pixel 7) from `playwright.projects.cjs`, and
`PDMUX_WEBKIT=1` adds `ui-mobile-webkit` (iPhone 14).

## Run what a change touches

`tools/affected-tests.mjs` says which tests a change needs, so a change is verified by the
tests that cover it and the whole suite stays for a release. It reads what the repository
already knows (workspace dependencies, `go list`, the `[TC-AREA-NNN]` tags and imports of the
specs, the files a test reads by path) and takes the rest from `tools/affected-tests.rules.json`,
which maps source paths to the areas of the tags. A new spec is found without touching the rules.

```bash
bun tools/affected-tests.mjs --base origin/main              # the plan for this branch, uncommitted files included
bun tools/affected-tests.mjs --base origin/main --run unit   # run it: unit | go | gates | e2e | all, in preflight's order
cd tests && E2E_BASE_URL=http://pdmux.localhost bun run-e2e.ts $(bun ../tools/affected-tests.mjs --base origin/main --e2e-args)
```

`--files <paths...>` plans explicit paths and `--json` prints the plan as data. The plan lists
the unit workspaces (everything that depends on a changed one), the Go packages (and every
package that imports them), the preflight gates a path can break, and the spec files.

- **full** means a path with global reach changed (the protocol contract, a shell stylesheet,
  the lockfile, the container and PodoKit configuration, auth and layout defaults, the
  e2e harness), so the whole category runs. The plan names the file that caused it, and
  `--e2e-args` prints nothing, which means the whole suite.
- **unmapped** means no rule knows a changed file. The selection is widened to everything of
  its kind and the file is listed so a rule can be added. A test keeps the number of unmapped
  tracked files at zero.
- Nothing is skipped for looking small: a comment can be a directive (`//go:build`,
  `// @vitest-environment`), so only a documentation file selects the audit alone, and only
  an i18n catalogue that gained keys is exempt. A deleted or renamed file selects everything
  that could read it, because the literal that names it no longer resolves.
- A setup file's imports select the whole browser set, and a run that leaves a selected part out
  (for example e2e without `E2E_BASE_URL`) exits non-zero and names it on the last line;
  `--allow-skipped` accepts that.
- `--run e2e` needs `E2E_BASE_URL` and never guesses a stack. A release still runs everything.

`tools/preflight.sh --changed`, which the `pre-push` hook runs, takes this plan and keeps to what a few minutes
allow: of a big workspace the nearest test files, no category that is **full**, no e2e. It prints
what it left out, and CI runs all of it but e2e on the pull request (`docs/CI.md`, "Local preflight").

## Workers and exclusive tests

The suite runs on one worker unless `E2E_WORKERS` says otherwise. For the whole
suite, more workers finish sooner:

```bash
E2E_WORKERS=2 bun run test:e2e
```

Set the count with `E2E_WORKERS`, not `--workers`: the global setup refuses more
than one worker when `E2E_WORKERS` is unset.

Every test shares one API, database, mail catcher, and SMS sink. A test that
changes state other tests rely on takes the `@exclusive` tag:

```ts
test("maintenance mode holds visitors back", { tag: "@exclusive" }, async ({ page }) => {
  // ...
});
```

Tag a test when it changes a server-wide setting (a feature flag, the
authentication configuration such as SMTP, social providers, or sign-up
approval, the site settings, or a module's settings) or the profile of a seeded
account. Each project has an `<name>-exclusive` twin, such as `ui-exclusive`,
that runs only the tagged tests, one at a time. Never empty the shared mail
catcher or SMS sink in a test: send to an address or number of the test's own
instead.

The `test:e2e` scripts run `run-e2e.ts`, which hands its arguments (a file,
`--grep`, `--project`) to Playwright. With more than one worker it runs
Playwright twice: first every test not tagged `@exclusive` on those workers,
then the tagged tests on one worker, even when a test failed in the first run.
The suite fails when either run fails. The second run reports to
`playwright-report/exclusive` and `test-results/exclusive`:

```bash
bunx playwright show-report playwright-report/exclusive
```

A plain `bunx playwright test` with `E2E_WORKERS` above 1 makes one run in which
the twins depend on every other test: a failing test there leaves the exclusive
tests not run, and selecting an exclusive test runs every other test first. Use
`bun run test:e2e` on more workers, and do not combine `--no-deps` with
`E2E_WORKERS` above 1.

Application-owned projects in `playwright.projects.cjs` get twins too. A project
that another project depends on is a setup project and keeps a single copy.

## Failed tests

A failed test keeps a screenshot and a page snapshot (`error-context.md`) in
its folder under `test-results/`. Passing tests keep nothing.

A local run records no trace, because recording one for every test makes the UI
tests on the dev server about 30% slower. To get the trace of a failure, rerun
the failed file with `E2E_TRACE=retain-on-failure`:

```bash
E2E_TRACE=retain-on-failure E2E_BASE_URL=http://pdmux.localhost bun run test:e2e ui/<file>.ui.spec.ts
bunx playwright show-trace test-results/<test folder>/trace.zip
```

The trace shows each action with the page before and after it, the console, and
the network log of the failed run. `E2E_TRACE` takes any Playwright trace mode.
On CI (`CI` set), which retries a failed test twice, the first retry records a
trace (`on-first-retry`) unless `E2E_TRACE` says otherwise.

The hydration helpers in `helpers/hydration.ts` (`ready`, `hydrated`), which
the `admin-dashboard` module adds, fail at once on a page that cannot hydrate:
SvelteKit's static error page (`src/error.html`), or a page that throws an
uncaught error and has not hydrated five seconds later.
SvelteKit also renders that error page in the browser when hydration fails,
after a page the server answered with 200. The cause is then in the browser: in
the helper's error, the dev server output, and the trace of a rerun with
`E2E_TRACE=retain-on-failure`.

On Linux, a container that starts or stops on the same host changes the
network, and Chromium drops the page's waiting requests with
`net::ERR_NETWORK_CHANGED`. The helpers load such a page once more and add a
`network-changed` annotation to the test; any other failure fails the test.

## Email tests

The email specs that the `admin-dashboard` module adds read messages from the
Mailpit at `MAILPIT_URL` (default `http://localhost:8025`). Before the first one,
each worker has the app send a password reset email to a throwaway account and
waits up to five seconds for it there. When it does not arrive, because the app
has no SMTP or sends to a catcher other than the one on that port, the email
tests skip with that cause. Set `MAILPIT_URL` to the Mailpit that receives the
app's mail to run them, and `E2E_REQUIRE_MAIL=true` to make a missing probe
message fail them instead of skipping.

The `podo dev` stack runs no Mailpit, so its email tests skip, also when another
project's Mailpit answers on port 8025: the probe email never reaches it.
Measured on 2026-10-18 with PodoKit 1.6.3: with another project's Mailpit on
port 8025 and no `MAILPIT_URL`, a whole two-worker run skipped all eight email
tests with "does not receive this app's mail" and failed none of them.

## pdmux accounts, one per worker

The pdmux specs that drive the fleet import `test` and `expect` from
`helpers/pdmux-test.ts` instead of `@playwright/test`. They run as accounts of
their own, never as the seeded `admin@example.com`:

- `pdmux-e2e@example.com` (`E2E_OWNER` in `helpers/pdmux-accounts.ts`) owns the
  `pdmux e2e` organization, whose fleet holds the live host `pdmux-e2e-host` and
  eleven offline filler hosts. `pdmux-e2e-host.setup.ts` signs it up in the
  `setup` project and writes the host's agent token to
  `playwright/.auth/pdmux-e2e-agent-token.txt`. The account must be an
  administrator: it creates the worker accounts, and only an administrator
  changes an organization's fleet. An `ADMIN_EMAILS` address may not sign up
  (PodoKit 1.6.4), so when the account does not exist, as after `e2e:reset`,
  setup signs in as the seeded `admin@example.com` and creates it with the
  admin role through `/api/auth/admin/create-user`. On a new stack, create that
  administrator first with `admin:bootstrap`, as the seed's error explains.
- Each Playwright worker signs in as `pdmux-e2e-w<N>@example.com`, where `<N>`
  is the worker's `parallelIndex`. On a worker's first test, the `e2eState`
  fixture creates the account as an administrator, adds it to the organization,
  gives it an empty saved layout, and saves its session in
  `playwright/.auth/pdmux-e2e-w<N>.json`. The worker accounts are created after
  the setup's user baseline, so the `cleanup` project removes them when the run
  ends and the next run creates them again. A `--no-deps` run reuses them. With
  `E2E_WORKERS` above 1, `bun run test:e2e` makes two Playwright runs and each
  has its own `setup` and `cleanup`: the first run creates and removes one
  account per worker, and the exclusive run, on one worker, creates
  `pdmux-e2e-w0` again.
- Both take their password from `E2E_SUITE_ADMIN_PASSWORD`. Without it they use
  the suite default, which is right only on a stack the suite created.

Pages and the `request` fixture get the worker's session by default. A context
or request context a spec opens itself passes `storageState: e2eState`, in hooks
too. `test.use({ storageState: userState })` still runs a block as the seeded
user.

The dashboard layout, the sidebar, and card preferences belong to the worker's
account, so workers never see each other's. The fleet belongs to the
organization, which every worker shares:

- Give each host, file, and storage key a test creates a unique name, and delete
  only what the test created.
- Type only into terminal sessions named by `workerSession()`, such as
  `pdmux-e2e-w0`. Two workers in one session type into the same shell.
- Tag a test `@exclusive` when it writes the organization's fleet settings, such
  as the host retention, or its integrations.

The terminal, git, and file specs need an agent connected to `pdmux-e2e-host`
with that token, and skip without one. Each run's setup mints one more token for
the host and revokes none, so an agent started with the first run's token stays
connected through the exclusive run.

The git specs need a repository on that host. Set `E2E_GIT_ROOT` for the setup
to a path **on the host** that is a checkout or holds checkouts one level down;
without it the setup uses this checkout's own path, which a host in a container
or on another machine does not have. `[TC-PDUI-157]` and `[TC-PDUI-174]` skip
when the host's own shell finds no repository there, and fail when it finds one
that the product does not show. The agent collects every 30 seconds, so wait
that long after it connects, and give the repository at least three commits.

Run the agent as an ordinary user. `[TC-PDFILE-050]` locks a file and skips when
the agent runs as root, which can read it anyway.

Run a copy of the agent binary for this, with a config file, state directory,
and tmux socket directory of its own, so it never touches an agent or a tmux
server already running on the machine:

```bash
dir=$(mktemp -d) && mkdir -m 700 "$dir/state" "$dir/tmux"
cp /path/to/pdmux-agent "$dir/"
# "$dir/config.json", mode 0600:
# {"server":"http://pdmux.localhost","token":"<playwright/.auth/pdmux-e2e-agent-token.txt>"}
env -u TMUX PDMUX_STATE_DIR="$dir/state" TMUX_TMPDIR="$dir/tmux" \
  "$dir/pdmux-agent" run --config "$dir/config.json"
```

Drop `TMUX` as above when the shell runs inside tmux. Without `-S` or `-L`,
tmux takes the server socket from an inherited `TMUX` before it looks at
`TMUX_TMPDIR`, so the agent would open the e2e sessions on the calling shell's
own tmux server. Keep the directory short, as `mktemp -d` does: a Unix socket
path holds about 100 bytes, and tmux fails with `File name too long` past that.
Stop the copy by its process id, and reach its tmux server only through an
explicit socket:

```bash
env -u TMUX tmux -S "$dir/tmux/tmux-$(id -u)/default" ls
```

⚠ A `tmux kill-server` without `-S` from inside tmux ends the calling shell's
server and every session on it. Measured: a cleanup written as
`TMUX_TMPDIR=<dir> tmux kill-server` did exactly that.

To run the whole suite on two workers against the containerized loop, with the
exclusive tests' report in `playwright-report/exclusive`:

```bash
E2E_BASE_URL=http://pdmux.localhost E2E_WORKERS=2 bun run test:e2e
```

Against raised limits two of the rate-limit tests skip. To run them, run the
rate-limit spec on its own, as [Rate limits](#rate-limits) describes.

Before a whole run, remove the accounts and hosts earlier runs left behind with
`bun run e2e:reset` from the repository root. It runs psql in the PostgreSQL
container, `pdmux-postgres-1` by default; on the `podo dev` stack, load the
database settings from `.env.docker` and name that stack's container:

```bash
(set -a && . ./.env.docker && set +a && E2E_POSTGRES_CONTAINER=pdmux-dev-postgres-1 bun run e2e:reset)
```

It deletes every account except `admin@example.com` and `user@example.com`,
and hosts labelled `e2e-*` or `pdmux-e2e*`. Before deleting, it looks for
accounts that still reach another host, in one of their organizations or their
personal scope. If any do, it names how many, deletes nothing, and exits 1.
Three switches control this:

- `E2E_KEEP_EMAILS=lab@example.com,me@example.com` keeps more accounts.
- `bun run e2e:reset -- --dry-run` lists the accounts it would delete and the
  refusal it would make, and changes nothing.
- `bun run e2e:reset -- --force` deletes them anyway, for a stack nobody else
  uses.

## Rate limits

A whole run sends more requests than the example limits in `.env.docker.example`
allow (`RATE_LIMIT_TTL=60`, `RATE_LIMIT_MAX=100`, and 20 for `/api/auth` while
`RATE_LIMIT_AUTH_MAX` is unset), so a local `.env.docker` raises them, for example
to `RATE_LIMIT_TTL=5`, `RATE_LIMIT_MAX=2000`, and `RATE_LIMIT_AUTH_MAX=2000`.

`api/rate-limit.api.spec.ts` reads each budget's limit from the API's
`RateLimit-Limit` header, so the whole run needs no `E2E_SKIP_RATE_LIMIT` against
raised limits. Two of its four tests skip there, each with its reason: the 429
test times its first 50 requests and skips when the rest of the 2000 would take
more than half of the time the test has left, and the session-read test skips
because the authentication budget (2000) is not below the runtime one (1000). To
run those two, run the spec on its own against the example limits:

1. Put the example values in `.env.docker` (delete the `RATE_LIMIT_AUTH_MAX`
   line) and restart the stack with `podo dev down`, then `podo dev watch`. The
   watch keeps the values it read when it started.
2. Run the spec. The runner needs no limits in its environment; when it sets
   `RATE_LIMIT_MAX`, `RATE_LIMIT_AUTH_MAX`, or `RATE_LIMIT_RUNTIME_MAX`, the spec
   expects the stack to use exactly that value:

   ```bash
   E2E_BASE_URL=http://pdmux.localhost bun run test:e2e --project=api api/rate-limit.api.spec.ts
   ```

3. Put the raised values back and restart the stack again.

Measured on 2026-10-18 with PodoKit 1.6.3: a whole two-worker run against the
raised limits, without `E2E_SKIP_RATE_LIMIT`, passed two of the rate-limit tests
and skipped the other two for the reasons above; the 429 test skipped with
"1951 more requests at 156 per second take about 12.5 s, more than half of the
24.5 s this test has left". The file alone against the example limits, with no
limits in the runner's environment, passed all four in 4.2 s, the 429 test in
1.2 s.
