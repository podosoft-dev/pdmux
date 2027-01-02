# Operations guide

What you need to actually run pdmux — deployment, agent onboarding, retention, backups and
incident response.

Folder transfers need a private persistent API spool and the additive database migration before
agents are upgraded. The API image uses `/data/file-transfers`; retain its volume across rollouts.
See [folder transfer deployment and compatibility](FILE-TRANSFERS.md#limits-and-deployment).

---

## 1. Deployment shape

This section describes the server deployment profile. The packaged desktop profile embeds the
same web and API builds and uses SQLite, local files, and in-process providers instead of external
PostgreSQL, Redis, and S3 services. Desktop data directories, backups, remote mode, and update
operations are documented in [`DESKTOP.md`](DESKTOP.md).

| Piece | Minimum | Recommended |
|---|---|---|
| API + web | two containers | behind a gateway (Caddy/Traefik/Nginx), serving everything on the **same origin** |
| PostgreSQL | 1 | a managed instance with automatic backups |
| Redis | 1 | shared by sessions, rate limits and job queues |
| Object storage | Silo | any S3-compatible service (stores commit patch bodies) |

Bundled storage uses `pgsty/silo` with the matching `pgsty/mc` client, both pinned to
`RELEASE.2026-09-16T00-00-00Z`. The existing `minio` service and volume names,
`STORAGE_PROVIDER=minio`, `MINIO_*` credentials, and `S3_*` settings remain compatible.
Object keys and bucket names are unchanged.

Before converting an existing MinIO volume, stop application writes and the storage service,
then take and test a complete `/data` backup, including `.minio.sys`, ownership, permissions,
deployment settings, and any encryption keys. Preserve the previous server image. Rehearse the
conversion on a restored copy before switching production. Recovery requires restoring the
complete backup and previous image together; changing only the image back can leave upgraded
IAM metadata unreadable by the previous server.

**Why the same origin matters**: the terminal connects from the browser to `/terminal/ws`. Putting
web and API on different domains makes cookies, CORS and the WebSocket upgrade all special cases,
and takes you back to the cross-origin traps an earlier tool ran into.

Run the web image with its default `bun ./build` command. HTTP and server-side `/api/*` proxying are
handled by the official SvelteKit Bun adapter. The edge gateway must route the two exact WebSocket
paths, `/terminal/ws` and `/agent/ws`, directly to the API; all other paths go to web. The supplied
Caddyfile and k3s Ingress already encode this order. Preserve `Upgrade`, `Connection`, cookies,
`X-Forwarded-Proto` and `X-Forwarded-Host` when using another gateway, and send `X-Forwarded-For` as
a single address (§1-3).

**A terminal opens for pdmux's own pages only.** The API looks at the `Origin` a signed-in browser
sends with `/terminal/ws` and refuses a page of another address (403). Its own are the address the
request itself went to (the `Host` the gateway passes on, so a tunnel with a name of its own works
without further settings) and every address in `CORS_ORIGIN`, patterns included: the same list a
sign-in is checked against. A gateway that puts another name in `Host` needs its public address in
`CORS_ORIGIN`. The log names each refused address once, as `Refused a terminal to a page at …`.
Without `CORS_ORIGIN` nothing is refused and the log says that once. API keys, the desktop app and
the iPhone app are not pages and are not asked.

### 1-1. ⚠ `vite dev` is not a serving path

The table above is **the whole serving shape** — what reaches users is **a container holding the
built app**. The Vite dev server that `bun run dev` starts is **a development tool**, not something
to serve to people.

This is not taste; the properties differ:

| | `vite dev` | container (build output) |
|---|---|---|
| one page load | **about 293** module requests | **around 10** |
| asset names | `?v=` and chunk names **move** on every re-optimise | content-fingerprinted, so they **do not move** |
| cache policy | revalidation is right in dev | fingerprints make **`immutable`** right |
| blast radius | **one** of 293 being stale or caught by an auth gateway kills hydration | not applicable |

⚠ **Putting a dev server on a public URL hands those properties straight to people.** That
happened: on a phone the screen "appeared briefly and then 500'd", and no server-side action
reached it. The table above is the whole of the reason.

If you must check something from a phone during development, do it **knowing that**; it does not
make it a deployment shape. From the moment a release is in someone's hands it is the container in
the table above.

### 1-2. Upgrading published images

Pin `PDMUX_VERSION` to an exact release. Back up PostgreSQL and the deployment `.env` before changing
it; `BETTER_AUTH_SECRET` in that file is required to decrypt stored OAuth and SMTP credentials.

**Upgrading from 0.27.x or earlier with shell workflows.** Starting in 0.28.0, automated input defaults
to on. An existing `session.pick` with `want: "shell"` can now take an extra shell when the explicitly enabled
ones are busy. A compatible agent can offer a shell with no viewer after more than ten minutes without activity.
An existing workflow can therefore start several jobs on one host.

Before upgrading, pause affected triggers and drain the runs. Review queued and paused runs too. They keep
their saved definitions, so cancel and restart them if they must use the new limits. On a version that supports
[session pool settings](WORKFLOWS.md#4-choosing-a-session), set `offered: "chosen"` on each affected pick,
set `maxPerHost: 1` to limit the workflow to one session per host, then publish the definition before resuming.
This preserves the organization's defaults for named input and note wakes. On 0.28.0 itself these fields
are unavailable. Keep the affected workflows paused or switch off *Allow automated input in every session*
in fleet settings before resuming. That also affects named input and note wakes that rely on the default.

**If workflows run on this server, let them end first** ([WORKFLOWS.md](WORKFLOWS.md) §5.11). An upgrade ends the commands and
AI questions whose answers the API is waiting for, and afterwards the agents update themselves, which ends the commands they run
(§2-3).

1. On the admin settings page, under *Application*, turn on *Hold new runs back before an upgrade*. New runs wait in the queue.
2. Wait until it says *Ready*. Runs that wait for a person do not hold it up and go on after the upgrade. If it says that
   automation is paused or workflows are switched off, undo that first: what is under way cannot end until then.
3. Upgrade as below. The switch stays on over the restart.
4. When the new release answers and the agents are back and updated, turn the switch off. The waiting runs start, oldest first.

⚠ **Nothing turns it off for you.** Forgotten, it keeps every workflow of every organization waiting. A run that cannot end in the
time you have can be cancelled on its page; its clean-up then still has to end.

While the API is down no webhook is received: a sender that does not try again loses that delivery, with or without this switch.

For the supplied single-host Compose deployment, upgrade in this order:

```bash
# Edit only PDMUX_VERSION in .env, then review the rendered project before it changes anything.
docker compose -f selfhost.compose.yml --env-file .env config --quiet
docker compose -f selfhost.compose.yml --env-file .env pull
docker compose -f selfhost.compose.yml --env-file .env up -d
docker compose -f selfhost.compose.yml --env-file .env ps
docker compose -f selfhost.compose.yml --env-file .env logs migrate
```

The one-shot `migrate` container uses the new API image and must finish successfully before API,
web, or worker containers move to that release. A failed migration leaves the previous application
containers and data in place; do not bypass the dependency or start a new API image against an
unmigrated database. Database migrations are forward-only, so recover with a corrected newer release
rather than trying to reverse the schema under an older image.

**Do not upgrade a PostgreSQL installation to the uncorrected `0.12.0` images.** Their application
migration files are emitted below `dist/migrations/src/migrations`, while the migrator searches only
`dist/migrations`. TypeORM can therefore report success without applying any application migration.
An HTTP 200 from the old readiness endpoint proves database connectivity, not schema compatibility;
host requests and agent reconnects can still fail. Use a subsequent release containing the fix
described in the `Unreleased` changelog, not a retagged or overwritten `0.12.0` image.

The corrected source no longer depends on where the bundler emits migrations. Since PodoKit 1.6.0 the
API build writes every source migration to `dist/migrations/<file>.js` with a `migrations.json` list,
fails when the output does not match `src/migrations`, and the migrators run exactly the listed files.
API and worker startup refuse a pending schema, and readiness includes `pdmux-schema`. No automatic
schema synchronization or credential rotation is enabled for PostgreSQL. Existing migration names,
timestamps, ledgers, and application data are preserved; SQLite keeps its separate desktop path.

For an installation already affected by `0.12.0`, inspect the migration ledger before doing anything
destructive. The missing `AddServiceExposures1731600000000` migration adds one defaulted host column,
three tables, and indexes; it does not require deleting hosts or re-enrolling agents. Recover through
the corrected release's normal migration command, or an operator-reviewed transaction running the
same migration from the affected image's actual path. Never mark it applied manually, drop the
database, or bypass the migration dependency to silence the error.

Before publishing migration changes, run `bun run test:migrations`. This uses disposable PostgreSQL 16,
never an existing deployment, and exercises the actual compiled `migrate:all` entry point against both
a fresh database and a populated `0.11.5` application schema. It checks transaction rollback, repeat
execution, and compatibility with old writes omitting the new column. On the same server, in a
database of its own made by the same migrations, it then runs the workflow engine's PostgreSQL spec
(`apps/api/integration/workflow-postgres.spec.ts`): the paths the SQLite engine spec cannot see, such
as the advisory lock that lets one run take an issue and what `jsonb` refuses. The specs beside it do the
same for what two connections write at the same moment, such as one job's end heard twice
(`job-locks-postgres.spec.ts`), and for the tables of host credentials and one delivery through them. To repeat the same test with
a locally built final API image, run `bun tools/test-migration-upgrade.mjs <image>` after building the
API (that runs the upgrade spec only: the engine spec needs the source). `bun tools/check-api-image-migrations.mjs <image>` inspects its embedded registry without a
database or network; the release workflow runs this for each native image before publishing its tag.
Pull requests and main pushes also build the final API image on native AMD64 and ARM64 runners and
run both checks against disposable PostgreSQL. These CI jobs neither publish images nor create tags
or releases, so upgrade compatibility can be verified before a release is approved.

**Installations with accounts must skip `0.11.0`.** Better Auth 1.7.0 made account identity the pair
`(issuer, accountId)`, and release `0.11.0` delegated directly to the generated schema migration,
which cannot choose a trusted issuer for existing rows. Releases from `0.11.1` filled the issuer
before that migration and installed a compatibility trigger so a container still serving the
previous release could keep creating accounts during the rollout.

Better Auth 1.7.3 returned account identity to `(providerId, accountId)`. Releases built on PodoKit
1.2.0 or later run a migration before Better Auth's generated one that:

- locks the `account` table and stops when two rows share a `(providerId, accountId)` pair;
- drops the issuer compatibility trigger and the `(issuer, accountId)` unique index, and makes
  `issuer` nullable;
- adds the unique `(providerId, accountId)` index; and
- on the desktop SQLite profile, drops the unused `issuer` column.

It is idempotent, so a repeated or interrupted migration is safe. If it reports duplicate
identities, keep the previous release running and resolve the duplicate rows by hand with verified
provider data before migrating again. Never infer ownership by email.

### 1-3. Client addresses behind proxies

Sessions, audit entries, rejected agent connections and MCP records store the address the API
resolved for the request, and request limits count by it. Two settings choose it, and both take the
**last** entry of `X-Forwarded-For`:

| Reader | Settings | What it takes |
|---|---|---|
| web server (pages, `/api/*`, `/mcp`) | `ADDRESS_HEADER=x-forwarded-for`, `XFF_DEPTH=1` | the last entry the gateway sent, which it forwards to the API as the only entry |
| API | `TRUSTED_PROXY_HOPS=1`, `TRUSTED_PROXY_HEADER=x-forwarded-for` | the last entry: the web server's, or the gateway's on `/agent/ws` and `/terminal/ws` |

```text
browser ─┐                            ┌─ web ── API    pages, /api/*, /mcp
         ├─ [edge proxy] ── gateway ──┤
agent  ──┘                            └──────── API    /agent/ws, /terminal/ws
```

One hop has to mean the same thing on both paths, so **the gateway sends exactly one address, the
client it resolved, to web and to the API.** Whatever a caller writes into `X-Forwarded-For` then
never reaches a record. The supplied Caddyfile does this with `header_up X-Forwarded-For {client_ip}`
on each `reverse_proxy`. Behind another proxy, add that proxy, and only that proxy, to Caddy's
trusted list, and keep the published port reachable from nothing else:

```caddyfile
{
  servers {
    trusted_proxies static 192.0.2.10/32
    trusted_proxies_strict
  }
}
```

`{client_ip}` is the socket peer unless the peer is trusted; then strict parsing takes the first
untrusted address from the right of the header that proxy sent.

⚠ **Without `header_up`, a gateway that trusts the proxy in front appends that proxy's address.**
Web and API receive `client, proxy`, both take `proxy`, and every session and rejected agent records
the same private address. Raising `XFF_DEPTH` or `TRUSTED_PROXY_HOPS` does not repair it: the web
server forwards a single address, so the API's one setting cannot suit both paths. A PodoKit Compose
deployment renders its own gateway from the profile's `exposure.trustedProxyCidrs`; check that every
`reverse_proxy` in the gateway service's rendered `CADDYFILE_CONTENT` carries the header before
relying on recorded addresses.

To check a running deployment, count recorded addresses by kind rather than printing them, for
example the recent rows of Better Auth's `session.ipAddress` and of `agent_auth_failures.sourceIp`
that equal the proxy's address. Any such row means the chain appends.

The `terminal.open` and `terminal.close` audit rows carry the address resolved for the request that
opened the terminal connection, by the same rule; a session an MCP client opens carries the address
of that MCP request.

---

## 2. Agent onboarding

### 2-0. What a person does and what AI does

**A person** creates the host. From there, a coding CLI running on that machine can do the rest
without opening the pdmux repository — read host state, fetch the install command, run commands.
Connecting it is §2-3; the contract is [`CONTRACTS.md`](CONTRACTS.md) C6-2.

### 2-1. The normal path — one line

1. Create the host in the UI (label, address, tags, service list). **The response that creates the
   host carries the enrollment code with it** — there is no separate step to issue a code
   afterwards. The dialog gives you a command to paste as-is.

   **Who may create one** depends on which fleet it is. In a **personal fleet** (a session with no
   active organisation — the `personal:<userId>` scope) **the user themselves** creates it. They are
   registering their own machine into their own scope, and that scope contains nobody else. An
   **organisation fleet** is shared, so as before **only administrators** change it — a member
   deleting a host or revoking a token changes the screen of a colleague working on that machine
   right now.

2. On the target machine:

```bash
curl -fsSL https://pdmux.example.com/install.sh | sh -s -- --code pdmxe_7Q4KM-9XZRB-8C3TF-N5HVW
```

Adding `--user` installs it as a per-user service in the home directory with no root. For a system
install, pipe into `sudo sh` (the script **does not call sudo itself** — that decision belongs to
the operator, and building the command line for them would mean printing the code to the screen
again).

Two things make that one line possible, and both are properties to protect.

- **The agent is one static Go binary.** No language runtime, no compiler on the target. The binary
  and its checksums are served **by pdmux itself** at `/agent/<version>/…` — no object store, no
  second hostname, no credentials.
- **`/install.sh` is not a static file; it is rendered per request.** It bakes its own origin, the
  version being published and **the sha256 of every artifact** into the body. So it can be read
  before being piped, and there is no way to turn checksums off — verification you can turn off gets
  turned off eventually, in somebody's Ansible role.
- **Run over an agent that is already there, it stops that agent first. If the install is then refused
  or fails** (a spent code, a disabled host, a binary that does not run), the script puts the previous
  binary back, starts the service again and says so; when it cannot start it, it names the command
  that does.
- **Stopping that agent leaves the host's open sessions.** Where its systemd unit lacks
  `KillMode=process`, which a unit written before agent 0.1.26 does, the script first writes the drop-in
  that the agent writes (§2-3), by the same rules. Where a file of the service says otherwise,
  `"serviceRepair"` is `false` or the file cannot be written, and sessions are open or detached jobs run (`agent.run`), it
  **installs nothing, says why and exits 8**. Give the service `KillMode=process` and run the same
  command again, or add `--end-sessions` to end them: `… | sh -s -- --code … --end-sessions`.

**An enrollment code (`pdmxe_…`) and a host token (`pdmux_…`) are different things.** The code is
**single-use, 15 minutes, one per host**, and that one line gets pasted into chat, lands in shell
history and gets photographed off a screen — if a long-lived token made that journey, every copy
would be a permanent fleet credential. The code dies in minutes. The answer to an expiry or a typo
is one press of **Regenerate**, and issuing a new code revokes that host's old one in the same call.

**The exchange happens inside the binary, not in the script.** Everything the shell holds is visible
to other accounts on that machine (argv in `ps`, temporary files). Had the script done the POST, it
would have to scrape the token out of the response and hand it back to the binary, and the thing
making that journey would be **a long-lived credential**. The token's path today is exactly one:
HTTPS response body → the process → **a 0600 configuration file**.

After installing, the script runs `pdmux-agent doctor` to confirm **an actual handshake**, and exits
7 on failure. An installation that writes files and declares success proves nothing except that
files were written. That handshake is a verification dial (`CONTRACTS.md` C6-1), so it does not take
the place of the agent the script has just started, and `doctor` can be run beside a working agent at
any time. With `--no-service`, where no agent ran before, the script ends by saying that the agent is
not running yet and how to start it.

### 2-1-1. When a host was created under the wrong account

Registration happens as whichever account was logged in. If there is one machine and you picked the
wrong account, **do not register again** — use **move to another account** on the host detail page
to correct the owner only.

```
POST /hosts/:id/move   { "targetEmail": "…" }
```

- **The agent keeps running.** No reinstall, no token reissue, and the socket is not dropped — tokens,
  services, repositories and metrics all hang off the host row and move with it.
- ⚠ **It is refused with a 409 if the target account already has that label.** Having already
  registered a duplicate is exactly this situation, so **first delete or rename the empty one** (zero
  tokens, never connected) and then move.
- You can only move hosts in your own scope. Somebody else's host is a 404.
- It is recorded in the audit log as `host.move`, together with the address it went to.

### 2-2. ⚠ A browser-oriented auth gateway in front will block the agent

If an access policy sits in front of the public dashboard domain, non-browser clients get **a login
page** back. The agent reads that as a failed handshake, and `/install.sh` receives HTML instead of a
shell script. The symptom reads as "the installer is broken", so suspect this first.

Do one of two things.

- Give `/install.sh`, `/agent/*` (release artifacts) and `/agent/ws` (the agent socket) a **bypass or
  service-token policy**. These paths have to answer anonymously anyway, which is why they are in the
  app's public path list too.
- Or let the host reach pdmux on a **private address** and pass that address with `--server`.

One related thing: **the install script's origin comes from the request headers, and the scheme is
decided by how that host looks.** Behind a proxy `x-forwarded-proto` is authoritative; reached
directly with no such header (loopback, private range) it is `http`, and a public name gives `https`.
Assuming https bakes **an unusable URL into the script**, and the very next thing that script does is
fetch a binary from that URL (observed symptom: `SSL routines::wrong version number`). Check that the
reverse proxy sets `X-Forwarded-Host`/`X-Forwarded-Proto` to **the name operators actually use**, and
state it explicitly with `--server` when an exception is needed.

### 2-3. The agent is a service — a remote update is "exit and be restarted"

The installer writes a systemd unit (Linux) or a launchd plist (macOS) with `Restart=always` /
`KeepAlive`. On Windows a scheduled task runs a supervisor that does the same
([Windows](install/windows.md#host-agent)). That fact is **the premise of remote update**: an update — sent automatically when an
outdated agent connects (`docs/VERSIONING.md` §7, step 5), or triggered from the dashboard — makes
the agent fetch a new binary, verify it, swap it and **`exit(0)`**, and the service manager does
the rest.

**Older macOS jobs.** The update candidate requires ordinary scheduling in the
installed pdmux plist. It replaces `ProcessType=Background` with `Standard` and
reads it back before swapping binaries. A user installation uses the account's
own permissions. A system installation running as a non-root account uses
`sudo -n` for the single `plutil` change. A failed repair, a conflicting explicit
policy or disabled repair (`"serviceRepair": false`) with a legacy value blocks
the swap. Correct that key as the owner and retry the update. Startup also checks
the job, including desktop links, and logs a warning on failure.

Persistence and activation have different times. launchd keeps the loaded
definition across a KeepAlive restart. The saved setting takes effect on the
next login for a LaunchAgent or boot for a LaunchDaemon. The agent leaves live
jobs and session engines running. Until then every program in the host's terminals
is slowed down. The host page and `pdmux-agent doctor` say so and what to do:
save the work and restart the Mac. Loading the job again by hand, or installing
the agent again, is not enough. A session engine or a tmux server that was running
before stays in the slow class, and nothing says so then, as only the job is looked
at. The agent never loads its own job again. Its diagnostic is
`service.slow_restart`, or `service.slow_not_fixed` when the file could not be
corrected. With `"serviceRepair": false` it sends none, and `doctor` says it
without a warning.

**macOS: machines on your local network.** From macOS 15 on, a program needs the person's permission to
reach other machines on the local network. An agent installed for one account is such a program, and macOS
counts everything run in its sessions as the agent. Without the permission, a connection to a server or a
machine on that network ends with `No route to host`. The internet is not affected, and neither are Apple's own
tools such as `ssh`. Turn on the entry that starts with `pdmux-agent` in **System Settings > Privacy & Security >
Local Network**, signed in to the Mac as that account.

Programs run from Terminal or over ssh are always allowed. So a command can work there and fail in a pdmux
session, and `pdmux-agent doctor` can pass beside an agent that cannot connect: its `local network` line says
so. A system installation needs no permission. On a Mac nobody sits at, an administrator can allow address
ranges for every program instead
([TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy)).

Five operational consequences follow:

- **With no supervisor the update is refused** (`NO_RESTART_SOURCE`). For an agent installed with
  `--no-service` or started by hand in a terminal, exiting is a hole it cannot come back out of, so
  refusing is more honest than trying.
- **The unit carries `StartLimitIntervalSec=0`.** With the default rate limit, a few minutes of server
  downtime lets restarts exceed the limit, the unit collapses into `failed`, and even after the server
  returns that host stays offline forever until somebody goes and runs `systemctl reset-failed`.
- **The unit carries `KillMode=process`.** A `session` terminal runs `tmux new -A`; when no tmux server
  is running yet, that command starts one **inside the agent's cgroup**. tmux detaches into its own
  process group, but systemd stops a unit by cgroup, so under the default `KillMode=control-group`
  every restart of the agent — a remote update, a plain `systemctl restart`, or a package manager
  restarting services after a library upgrade — ends the tmux server and everything running in it.
  The new agent then recreates an **empty** session under the same name, so the loss looks like
  "the session is there but the work is gone". With `process`, only the agent is signalled.
  launchd needs no equivalent: it cleans up by process group, and the tmux server leads its own.
- **The unit carries `OOMPolicy=continue`.** What a terminal runs is in the agent's cgroup too. Under
  systemd's default, `stop`, one program that the kernel ends for using too much memory ends the whole
  service: the agent stops, and every terminal of the host is cut off. With `continue` only that program
  ends. An agent that is ended itself is still started again (`Restart=always`).
- **A restart kills shell panes.** Sessions survive and reattach; `shell`-target panes and
  whatever was running in them end. That is why the confirmation dialog shows both numbers up front.
  ⚠ The first half holds only where the tmux server is outside the agent's cgroup or the unit has
  `KillMode=process`. An update from 0.1.51 on sees to that first (below), and so does `/install.sh`
  when it is run again (§2-1).

⚠ **An update does not rewrite the unit, so the agent adds what an older one lacks.** Under a systemd
unit that does not have one of these two settings, it writes one drop-in,
`<unit>.d/50-pdmux-agent.conf`, has systemd read the unit files again (`daemon-reload`), and checks
what is in force. It restarts nothing.

**For `KillMode` this happens before the new binary is put in place**, because the restart of that very
update would end the sessions. The agent that updates runs the new binary once to see that it can
connect (that is so in every version), and in that run the new binary has the service put right. Where
it cannot, and a session is open that would end, the run fails: **the update is given up, and the old
agent and its sessions go on.** The host page says so and shows one command. Run it on the host and
update the agent again. A host without open sessions is updated all the same, and so is one whose
operator wrote another `KillMode`. `OOMPolicy` never holds an update up; the agent adds it when it
starts.

**A unit that you wrote or renamed** is protected too, whatever its name is, and never changed: the agent
repairs only the names the installer writes, `pdmux-agent.service` and `pdmux-agent-<name>.service`. Where
such a unit lacks `KillMode=process` and a session or a job would end, the update is given up. The host
page says what to add, and the reason in the agent's log names the unit and the command. Open the unit,
add the setting, and update the agent again:

```bash
sudo systemctl edit my-pdmux.service      # `systemctl --user edit` for a user's service
# [Service]
# KillMode=process
```

`systemctl edit` has systemd read it; after a change in an editor of your own, run
`systemctl daemon-reload`. This holds for the unit whose main process is the agent. A start script has
to `exec` the agent: where the script stays, it is the main process, and its unit is taken for one like
`tmux.service`, in which somebody started an agent by hand. The settings of those do not matter to an
update.

| Agent, in a unit the installer names | How it writes the file |
|---|---|
| a `--user` service, or a system service that runs as root | itself |
| a system service of another account | `sudo -n`, when the account is in the group `sudo`, `wheel` or `admin`. `-n` never asks for a password |
| any other, or one whose sudo asks for a password | not at all: the host page and `pdmux-agent doctor` say why and show one command to run on the host |

- **This is the only thing the agent runs as root.** The command and the file's text are compiled into
  it. The one part that varies is the unit's name, which is checked. The server cannot ask for it, and
  nothing from the config file or the environment is in it. The host's sudo log shows it.
- **A value you wrote wins**, in the unit or in another drop-in, also one you write later. systemd's own
  default does not count as a choice. `systemctl edit pdmux-agent` is the place for yours.
- **One try per agent version when it starts, and one in each update.** A refusal counts as one, so a
  host whose sudo says no is not asked at every start.
- **To switch it off**, put `"serviceRepair": false` in the host's `agent.json` and restart the agent.
  Do it before the update if the agent must not touch the service at all. An update that would end open
  sessions is given up there too. The file an earlier start
  wrote stays until you delete it. `pdmux-agent uninstall` deletes it with the unit.

```bash
systemctl show pdmux-agent -p OOMPolicy -p KillMode     # what is in force
```

On Debian and Ubuntu, `needrestart` maps processes holding an outdated library to the unit whose cgroup
they are in. The shells inside tmux sessions make it pick `pdmux-agent.service` after routine upgrades,
even though the agent itself is a static binary. With `KillMode=process` that restart is harmless apart
from a brief terminal reconnect; to skip it entirely, add
`$nrconf{override_rc}{qr(^pdmux-agent)} = 0;` to a file in `/etc/needrestart/conf.d/`.

### 2-4. Air-gapped and manual installs (`--token`)

A machine that cannot reach pdmux, or where you have decided not to execute `/install.sh`, is
installed with a **long-lived token**. Issue one from the host detail page — the plaintext is shown
**once, on that screen** (the server keeps only a hash). A person moves the binary.

```bash
# verify the transferred binary (SHA256SUMS is in `sha256sum -c` format) and install it
sha256sum -c SHA256SUMS --ignore-missing
sudo install -m 755 pdmux-agent-linux-amd64 /usr/local/bin/pdmux-agent
sudo pdmux-agent install --server https://pdmux.example.com --token pdmux_xxx
sudo systemctl daemon-reload && sudo systemctl enable --now pdmux-agent.service
pdmux-agent doctor          # configuration, tools, PTY and a real handshake
```

**Installing again keeps the host's own settings.** `install` puts the new server and token into the
`agent.json` that is there and leaves every other key as it is: `dispatch`, `tempFiles`, `hooks`,
`sessionRoot`, `role`, `logLevel`, and keys the agent does not know. What the command line says
(`--hostname`, `--no-hooks`) wins over the file. A file that cannot be read, or is not a JSON object,
stops the install before the enrollment code is used, and the file is not changed: repair it, or move
it away to start from nothing. For a system install the file must not be a symbolic link.

**A zero-downtime token change is: issue a new token → update the agent's configuration
(`pdmux-agent install --token …` then restart) → revoke the old token.** Follow that order and there
is no connection using the old token at revocation time, so nothing drops.

> ⚠ **Revocation now closes a live connection immediately.**
> `POST /hosts/:id/tokens/:tokenId/revoke` closes sockets accepted with that credential using
> `4003 agent token revoked` (only connections made with that token — if the same host is connected
> with another valid token, that agent stays). Previously it blocked only the *next* connection, so a
> socket opened with a leaked key stayed alive for days.
>
> ⚠ **The "rotate" button is not zero-downtime.** Rotation issues a new token and **revokes the old
> one** in one call, so the running agent is dropped, retries with the old secret and is refused with
> 401 — that host is offline until the new plaintext is installed on that machine. This makes visible
> the outage rotation always caused (the old secret was invalid immediately, and the agent only found
> out at its next reconnect). When you need zero downtime, use the three steps above instead. Rotation
> is the right tool for **responding to a leak** (cut that credential now and take a new one).

### 2-5. Common to both

After installation, collection intervals, git roots and probe targets are changed **on the server**
(no reinstall). The moment you save, **a `config` frame is dispatched per host to connected agents**,
and the agent re-tunes its timers, collectors and probe list on the spot with no reconnect. A host
that was off at that moment receives the same configuration in the `welcome` of its next connection
(nothing is queued).

**Disabling a host also drops the agent that is attached right now.** The card's toggle (or
`PUT /hosts/:id/enabled`, `PATCH /hosts/:id {"enabled":false}`) closes that host's socket with
`4002 host disabled` and refuses later attempts with 403 — if you switched it off to stop the machine,
it actually stops (previously only the next connection was refused, so the card kept updating after
you turned it off). **Tokens are not revoked**: switch it back on and the agent reconnects on its own
backoff and attaches as before (no reinstall, no reissue, nothing to do on that machine). Terminal
panes that were open lose their connection and have to be reopened.

**Deleting a host is irreversible. And it also drops the attached agent.** `DELETE /hosts/:id` takes
**that host's tokens, enrollment codes, services and commit metadata** with the row
(`onDelete: CASCADE`) and closes the socket with `4004 host deleted`. The different code from
disabling is exactly the difference between the two operations — disabling keeps the tokens so one
toggle brings the same agent back, while **deleting takes the tokens too, so the agent still sitting
on that machine is refused forever.**

> **If you deleted one by accident** — the agent is still installed on that machine, looping through
> restarts and receiving `401`. Recovery is not a toggle but **re-registration**:
>
> 1. **Register the host again** (add a card / `POST /hosts`). **The id is new** — the resource
>    samples, commit metadata and layout placements accumulated under the old id were deleted with it
>    and are not coming back (short of restoring the database from a backup; §4). The label can be
>    reused as-is.
> 2. Use the **enrollment code** from the registration response (15 minutes) to bind that machine's
>    configuration to the new host — `sudo pdmux-agent install --server <origin> --code pdmxe_…` and
>    restart the service (`sudo systemctl restart pdmux-agent.service`, or
>    `systemctl --user restart …` for a per-user install). **The binary does not need re-downloading**
>    — `install` only puts the new server and token in the configuration file and rewrites the unit.
>    If air-gapped, issue a token and swap it in with `install --token` as in §2-4. Finish with `pdmux-agent doctor` to confirm the
>    handshake.
> 3. The card starts filling again. **Metrics and commit details accumulate from scratch** (the agent
>    re-collects within its budget).
>
> If you only meant to stop it for a while, the answer is **disable, not delete** (paragraph above).
> That one comes back for free.

**Security posture**

- A token's scope is one host. On a leak, revoke that host only — and revocation **terminates
  connections opened with that token immediately**.
- Enrollment codes are single-use, 15 minutes, and at most one is alive per host (enforced by a
  partial unique index).
- The enrollment endpoint has to be public (a machine mid-install has no session). So it is rate
  limited to **10 per minute per address** and the code space is 100 bits — in that combination,
  guessing is not a search, it is a queue.
- A bad code answers with **the same 401** whether it was malformed, unknown, expired, already spent
  or revoked. Distinguishing them turns it into an oracle that says "this code exists, it is merely
  expired". An operator sees the real reason at `GET /hosts/:id/enrollments/current`.
- The agent opens no inbound port. No firewall rule to add.
- Host registration, code issue/revoke/consume, token issue/revoke, opening a terminal and agent
  updates are all recorded in the audit log (`/admin/audit`). **Neither codes nor tokens go into audit
  entries.**
- The agent's logs mask tokens.

### 2-6. Attaching an AI CLI — the hosted MCP endpoint

From **Coding CLI access** on the host detail page, issue an API key scoped to that host and copy the
configuration for your CLI. There is one endpoint: `https://pdmux.example.com/mcp`.

```
Codex   codex mcp add pdmux --url <origin>/mcp --bearer-token-env-var PDMUX_MCP_KEY
Claude  {"mcpServers":{"pdmux":{"type":"http","url":"<origin>/mcp",
          "headers":{"Authorization":"Bearer ${PDMUX_MCP_KEY}"}}}}
```

⚠ **The copied configuration contains no plaintext key.** Only the environment variable's name goes
in — a configuration block is the thing on this screen most likely to be committed to a repository,
and a secret riding in one leaks structurally. The plaintext is shown once, right after issue, and the
server keeps only a hash.

**A key's scope is one host.** No tool takes a host id, so there is no way to name another machine,
and **there is no tool that creates a host** — with one, the credential would widen its own scope. A
read-only key refuses `run_command`. Revocation and expiry take effect immediately.

| Tool | What it does |
|---|---|
| `host_detail` | what this host is, whether the agent attached, and what it can do |
| `host_metrics`, `host_sessions`, `host_services`, `host_usage`, `host_repos` | reads |
| `host_install_command` | issues a fresh enrollment code and gives **one line to run** (it does not run it) |
| `run_command` | runs one command and returns the exit code |

**MCP does not run the install command for you.** That means a shell on the target machine, and that
shell belongs to the person sitting in front of it. The tool hands over a line to paste.

The **skill bundle** (`GET /agent-kit`) is documentation telling a CLI in what order to use these
tools. The manifest carries a sha256 alongside it, and the installer writes only inside
`.claude/skills` and `.agents/skills` — it **does not touch a root `AGENTS.md` or `CLAUDE.md`**.

---

### 2-7. Publishing HTTP services with Cloudflare Tunnel

This feature is for a registered host service that must be reachable outside its loopback or LAN.
It supports **HTTP and HTTPS origins only**. It does not expose arbitrary TCP sockets.

In **Fleet settings**, provide a scoped Cloudflare API token and select an active zone, a base domain
inside that zone, and an existing reusable Access policy. The token needs the current equivalents of:

- Zone Read, so pdmux can list and validate the selected zone;
- DNS Write for that zone;
- Cloudflare Tunnel Write for the account; and
- Access Apps and Policies Write for the account.

The token is validated before it is stored, envelope-encrypted with a key derived from
`BETTER_AUTH_SECRET`, excluded from API responses and audit metadata, and never returned to the
browser. Keep `BETTER_AUTH_SECRET` stable and backed up: changing it makes stored integration
credentials undecryptable.

Each host gets **one dedicated, remotely managed tunnel**. A service exposure contributes one
ingress rule whose origin is `http://127.0.0.1:<registered-port>` or its HTTPS equivalent. In the
default Access mode, pdmux creates the Access application first, writes the complete ingress list
with a terminal `http_status:404` rule, and creates DNS last. Public mode omits the Access application
and requires a separate confirmation in both the browser and API.

**Give pdmux an exact DNS record, or give exposures a base domain of their own** (for example
`apps.example.com` when pdmux is at `pdmux.example.com`). When only a wildcard record such as
`*.example.com` covers a name, Cloudflare accepts a new exact record for it, and that record takes the
name's traffic. pdmux therefore refuses, before it writes anything to Cloudflare, a hostname that is

- the host of `BETTER_AUTH_URL`, of an address in `CORS_ORIGIN`, of `NOTIFY_LINK_ORIGIN`, or of a VM
  provider's enrollment address; or
- held by another exposure of this pdmux.

The answer is 409 `EXPOSURE_HOSTNAME_TAKEN` and does not say who has the name. pdmux cannot know the
other sites that only your wildcard record covers: give those an exact record too. An exposure that was
made with such a name earlier keeps working until it is removed or given another hostname.

The agent owns the connector process, but not as a system package:

1. It reads Cloudflare's latest release metadata from the official GitHub repository.
2. It accepts only the asset for its OS/architecture, bounds its size, checks the published SHA-256
   digest, and executes `cloudflared --version` before an atomic swap.
3. It keeps the previous verified executable beside the current one and restores it if the candidate
   exits during startup.
4. It passes the remotely managed tunnel token through `TUNNEL_TOKEN`, never an argv value. The
   agent log registers the token for redaction. The status stays `connecting` until cloudflared
   writes its pidfile after the first successful edge connection; process survival alone is not
   reported as a working tunnel.

The binary, cached release metadata and rollback copy live below the agent's private state directory
in `cloudflared/`. Removing the last exposure removes DNS first, then ingress and Access, then the
dedicated tunnel's registered connections and the tunnel itself. Connection cleanup uses Cloudflare's
separate `DELETE /accounts/:account/cfd_tunnel/:tunnel/connections` endpoint; a query flag on tunnel
deletion does not clear active connectors. Local exposure and connector rows are deleted only after provider cleanup, so a
failed Cloudflare request leaves the identifiers available for an idempotent retry. A host or service
delete uses the same cleanup path and fails closed instead of orphaning an externally reachable
resource.

| Symptom | Check |
|---|---|
| No zones or policies after checking the token | Verify Zone Read and Access Apps and Policies permissions, and that the policy belongs to the zone's account. |
| “Update and connect this host's agent” | The connected agent predates managed connectors. Update it and wait for a new hello before publishing. |
| `Installing connector` does not progress | The host must reach GitHub release metadata/assets and Cloudflare over outbound HTTPS. Inspect the agent log for the stable connector error code. |
| Exposure removal or host deletion returns an error | Provider cleanup failed safely. Correct token/network access and retry; do not delete database rows by hand. |

### 2-8. Virtual machines at a provider

When hosts are virtual machines on a Proxmox VE you run, connect it under **Settings → VM
providers**, and pdmux powers them from their terminals — sleep, wake, restart — and creates
machines from a template that enrolls itself on first boot. Token privileges, the template
recipe and the codes are in [VM-PROVIDERS.md](VM-PROVIDERS.md).

| Symptom | Cause and fix |
|---|---|
| A new machine stays at "waiting for its agent", then `VM_ENROLL_TIMEOUT` | Its template does not enroll on first boot, or the machine cannot reach the provider's *Address new machines reach pdmux at*. Fix the template or the address, then **Retry registration** |
| Two machines from one template get the same address | The template kept its `/etc/machine-id`, so every clone has the same DHCP client id. Empty it in the template |
| A machine is asleep but a scheduled backup of it failed | Hibernated Proxmox machines are locked. Fence sleep with *Only hibernate machines tagged*, and take those machines out of the backup schedule (pdmux can back up before sleep) |

---

### 2-9. Notifications

pdmux sends events to PodoKit's notifier, and administrators route them under **Admin → Settings →
Notifications**: targets (Telegram, Slack, Discord, Teams, ntfy, a signed webhook, Pushover, email)
and rules (an event glob, a minimum severity, a throttle). The **pdmux events** tab beside it lists
every event with its default severity; the names are a contract with saved rules and only grow.

The address a notification goes to has to be public, also that of the operator channels' webhook (the
settings page or `NOTIFY_WEBHOOK_URL`). For a receiver inside the network, list its host in
`NOTIFY_PRIVATE_HOSTS` (comma-separated) and restart the API. Until then nothing is sent there, and the
settings page's test and the API log say `private address not allowed`. The operator webhook follows no
redirect: enter the address it leads to. Only a signed-in administrator changes its address, no API key.

A target's stored secret goes only to the server it was entered for: another ntfy server is refused
(`TARGET_SECRET_REQUIRED`) until its access token is entered again or removed, and another webhook URL
until its signing secret is. The SMTP password is kept the same way: another host or port, or turning
TLS off, is refused (`SMTP_PASSWORD_REQUIRED`) until it is entered again. Only a signed-in administrator
changes the mail server and the other sign-in settings; an API key is refused (`docs/MCP.md` §1).

| Event | Sent |
|---|---|
| `session.waiting` | once per wait, when a coding CLI asks a question |
| `session.restarted` | when a session name returns under a new engine id |
| `usage.threshold` | once per usage window and reset, at `PDMUX_NOTIFY_USAGE_PCT` used (default 90, 0 = off) |
| `host.offline` | once per outage, after `PDMUX_NOTIFY_OFFLINE_AFTER_SEC` of silence (default 300, at least 60) |
| `workflow.run.*`, `workflow.step.failed` | run started, succeeded, failed, cancelled, needs attention; a failed step that the workflow does not go on from (a `failure` edge, a default one or `onError: "continue"` takes it: nothing is sent). A run that only looked (`issue.find`, a `GET`, `condition`, `delay`) sends no started or succeeded, so a schedule polling an empty queue is silent until it finds something or fails |
| `workflow.approval.requested` / `.decided` | an approval waits; somebody decided it |
| `workflow.notify` | a workflow's notify step, with the level its author chose |

- A notification names the host, session or workflow and links to this server (`NOTIFY_LINK_ORIGIN`,
  else the first `CORS_ORIGIN`). It never carries terminal contents, command output or secrets;
  only a notify step sends text, and that text is what its author wrote. A message over 4,000 characters is cut with a closing sentence saying so, before it reaches a channel; the run's page keeps what the step sent.
- An approval notification has one button per option (up to five). A button opens a confirmation
  page: the link is single-use for the whole notification, expires with the approval, and decides
  only for a signed-in person who could decide on the approvals page (the run's owner or the fleet's
  administrator).
- The session and usage detectors remember what they reported in the API process. After an API
  restart a wait that began more than five minutes earlier is not reported again; a usage window
  may be. A host that went quiet while no API process ran is not reported.
- The desktop app sends no notifications.
- `session.waiting`, `session.restarted`, `usage.threshold`, `host.offline` and
  `workflow.run.failed` can also start workflows (`trigger.event`, [WORKFLOWS.md](WORKFLOWS.md)
  §3.2). That does not depend on a target or a rule: an event fires workflows even when no
  notification is routed, and the rules above do not filter what a workflow sees.

### 2-10. Host credentials

A fleet administrator can keep a token or a key on the server and assign it to hosts, by tag or one by
one, instead of signing in on each host by hand (`docs/CONTRACTS.md` C8). Values are encrypted in the
database with `BETTER_AUTH_SECRET`, together with the row and the scope they belong to, and no route,
log line or audit entry returns them. A connected host is sent what it should have at once, and any
other when it connects; what became of it is shown for each host (`docs/CONTRACTS.md` C8-2).

- **Administrators only, signed in.** An API key cannot list, add or assign them, whatever its tier, unless it was
  given the extra permission `hosts:credentials`. No key adds one or replaces a value.
- ⚠ **An API key with `hosts:credentials`** (`docs/MCP.md` §1) is as good as every credential of the scope it was made in: whoever has it
  can add a machine of their own as a host and have the values sent there. Give it for a day, not for months. After a
  leak, (1) take the permission back or delete the key, (2) change every credential at its issuer and enter the new
  value here, (3) look in the audit log for what the key did (each row names it and the permission): tags, targets,
  hosts, install codes and host tokens all stay.
- **A VM provider is confirmed before its machines receive credentials.** After an update every provider
  is unconfirmed, and it is again when an API key changes where its machines come from or report to.
  Until an administrator opens it in Settings, checks the addresses shown there and saves it, no machine
  with a tag that carries a credential is made there (`VM_PROVIDER_UNCONFIRMED`). Other machines are not affected.
- **A tag that carries a credential is an administrator's too.** An API key or a coding CLI that
  creates hosts or changes their tags is refused for such a tag, also for taking one off when the host would then
  receive the credential of another tag, and cannot have an install code or a
  token made for a host that receives a credential (`docs/CONTRACTS.md` C8-1), without that permission. A script
  that does this today needs a tag without credentials, or a person for that step. Before the first credential goes on
  a tag, look at the codes and tokens its hosts already have: they keep working.
- **Prefer a credential made for one purpose, with an expiry.** Whoever can open a session on a host
  can read what that host was given, and removing a credential here does not make its issuer forget
  it. After a leak, revoke it at the issuer first.
- **`AGENT_UPDATE_REQUIRED`** means that the host's agent is too old to take credentials: update it.
- **A file without a path** is on the host in the agent's state directory, as `credentials/<name>`:
  `~/.local/state/pdmux/credentials/<name>`, or `/var/lib/pdmux/credentials/<name>` where the agent is
  installed for the whole system. No command is told where it is.
- **`CREDENTIAL_HELD_UNKNOWN`** means that the host has a value this server never gave it. It is sent
  nothing until somebody sends again (§4-0), or until it no longer names a value that this server has no
  record of giving it.
- **A failed delivery** is tried again after 1, 5 and 30 minutes and then left until the host connects
  again or somebody applies it again.
- **A sign-in credential signs a CLI in** (`codex`, `gh`) under the account the agent runs as, and
  withdrawing it signs that CLI out, also when a person signed in there since. Withdrawing does not make
  the issuer forget the token. A host may have the variable `GH_TOKEN` or `GITHUB_TOKEN` as well:
  the sign-in is stored all the same, and in a session that has the variable `gh` uses the variable. A host whose `gh` has two accounts cannot be signed out by itself
  (`CREDENTIAL_LOGOUT_FAILED`): run `gh auth logout` there.
- **An API key with `conversations:use`** (`docs/MCP.md` §1) reads the chats of its scope and prompts their CLIs
  in the person's name. In an organization that includes what colleagues wrote. Take the permission back on the
  settings screen; the audit log names the key at every change and once a day for reading.
- **An API key with `teams:share`** (`docs/MCP.md` §1) opens its person's hosts, sessions and workflows to their
  teams, a shell on a host included. What it shared stays after the permission ends: look at the shares themselves.
  The audit log names the key.
- **An API key with `users:approve`** (`docs/MCP.md` §1) lets whoever holds it approve a waiting sign-up, so a
  person you do not know can sign in. Approvals stay after the permission ends: ban or delete the account on the admin
  Users page. The audit log names the key at every approval (`user.update`).
- **An API key with `teams:manage`** (`docs/MCP.md` §1) makes teams in the organization it was made in and changes who is in
  them, and so who reaches what is shared with a team. After a leak take the permission back, then look through the teams:
  what was changed stays. In the audit log look for `team.member_add` and `key.permission.used` with that key.
- **An API key with `organizations:invite`** (`docs/MCP.md` §1) brings people with an approved account into the organization it was
  made in, and a member can type on every host there. After a leak take the permission back, which ends the invitations that
  wait, then look through the members: whoever joined stays. In the audit log look for `key.permission.used` with that key.
- **Signing in with a device code** is one person's own account on one host. Everybody who can open a
  session there then works as that person, so it needs an administrator, or a key of theirs with the extra
  permission `hosts:ai-sign-in` (`docs/MCP.md` §1), and is in the audit log. To
  take it back, sign out on the host (`codex logout`, `gh auth logout`) or at the provider.
- **Open sessions keep the value they were started with.** After replacing one, the count of sessions
  with an earlier value says how many to end.
- **A deleted credential stays listed as being withdrawn** until every host it was sent to confirms
  the removal. A host that never comes back stays in that list until the host itself is deleted, and
  what it had stays on the machine: the deletion names it, and the audit log keeps the names.
- **Withdraw before moving.** A host with credentials cannot be moved to another account.
- The desktop app keeps none, and a computer it shares with a server receives none.

After restoring a database or changing the secret, see §4-0.

### 2-11. AI CLIs on hosts

A fleet administrator can have pdmux install Claude Code, Codex and opencode on hosts, in one exact
version each, by tag or one by one (`docs/CONTRACTS.md` C10). A new version is never taken by
itself: somebody saves it. An API key can do the same once it was given `hosts:ai-cli` (`docs/MCP.md` §1).

- **The server needs the internet when a version is saved**, for `downloads.claude.ai`,
  `releases.openai.com` and `registry.npmjs.org` over HTTPS and without a redirect. **The hosts need it
  for the download**, from the same names.
- **Many hosts at once.** A change that reaches several connected hosts goes to each at a random moment within
  30 seconds. Each then fetches up to 326 MB; a line slower than 0.5 Mbit/s does not finish in time.
- **The lowest versions** are Claude Code 2.1.118, Codex 0.145.0 and opencode 1.19.0. An older Claude Code or
  opencode would update itself or a CLI that a person installed there.
- **Codex is checked by hash alone.** Its vendor's two lists must agree, and both come from the same
  place. The others are signed (C10-1).
- **The vendors' keys are part of the release.** When a vendor changes its key, saving a new version
  fails with `AI_CLI_NOT_VERIFIED` until pdmux is upgraded. What is installed already goes on working.
- **`AI_CLI_DIGEST` on a host** means that the file is no longer the one that was verified. Do not work
  around it: ask why the vendor's file changed, and choose another version.
- **`AGENT_UPDATE_REQUIRED`** means that the host's agent is too old to install them: update it.
- **A failed install** is tried five times over about two and a half hours and then left. Repair the
  cause, then apply it again. One that waits for sessions to end is not a failure: it goes on when they end.
- **Machines cloned from one image** share the id that names the agent's folder. That matters only where they
  also share a home: give each its own `/etc/machine-id` (`docs/AGENT_GO.md`).
- **Everybody who may give a host a tag can bring it the CLIs of that tag.** They are verified files an
  administrator chose, so unlike a credential's tag this one is not reserved.
- A CLI that a person installed on a host stays as it is.
- **"A shell on this host does not find …" on a host's page** means that pdmux linked the CLI into
  `~/.local/bin` of the agent's account and the login shell's `PATH` does not have that folder, as for
  `root` on a plain Debian 12. Typing `claude` answers "command not found"; workflows are not affected.
  pdmux changes no shell file, so add the folder yourself, for `sh`, `bash` and `zsh` with
  `export PATH="$HOME/.local/bin:$PATH"` in the file the shell reads at login, such as `~/.profile`,
  then open a new terminal. The message goes at the agent's next look, within an hour or when it
  restarts.

## 3. Retention and capacity

| Data | Default retention | Adjusting it |
|---|---|---|
| resource samples | 7 days (30-second interval) | admin settings → a cleanup job deletes periodically |
| commit metadata | a window per repository (300 commits by default) | anything outside the window is cleanup fodder |
| commit patch bodies | the same lifetime as the metadata | object storage; deleted with the metadata |
| session notes ([SESSION-NOTES.md](SESSION-NOTES.md)) | 30 days for people to read; a session receives a note for 24 hours at most | `sessionNoteRetentionDays`, 0 to 90 for each organization; 0 keeps a note only while its session can receive it |
| audit log | indefinite (recommendation: archive per your policy) | admin settings |

A sense of size (estimated from measurements): a commit patch averages around 24 KB. Two hosts × 15
repositories × a 300 window is **about 100 MB**. Resource samples are 2,880 rows per host per day —
negligible at 7 days' retention.

Watch the collection budget alongside it: building 15 repositories × 300 commits at once on a cold
start stalls the loop, so it fills newest-first within **a per-pass budget** (120 by default). The
screen shows what remains as "still collecting (N)".

PostgreSQL connections: each API and worker process opens PodoKit's query pool (`DB_POOL_MAX`, 20,
plus one probe connection), the authentication pool (`DB_AUTH_POOL_MAX`, 10) and pdmux's own TypeORM
pool (`PDMUX_DB_POOL_MAX`, 10), so up to 41 connections. A deployment profile sets
`PDMUX_DB_POOL_MAX` in `runtimeConfig` and lists `{ "sizeKey": "PDMUX_DB_POOL_MAX" }` in
`dependencies.postgres.appPools`, so `podo deploy doctor` and `podo deploy plan` count the TypeORM
pool too. One API and one worker then hold at most 82, and a migration adds 2, of the 97 that the
default `max_connections` of 100 leaves.

Each connection of pdmux's own pool sets `default_transaction_isolation` to `read committed` when it
opens, so another default of the server, the database or the role does not change how it works.

---

## 4. Backup and recovery

- **PostgreSQL is the source of truth** (organisations, users, hosts, services, layouts, commit
  metadata, audit log). Regular dumps are mandatory.
- **Object storage is reproducible** — losing it means the agent rebuilds it (details read "collecting"
  meanwhile).
- **Redis is cache and queues.** Losing it drops sessions and empties queues; it is not a recovery
  target.
- **Keep `BETTER_AUTH_SECRET` with the backup.** Settings encrypted in the database (OAuth secrets,
  SMTP passwords, host credentials) are unlocked with it. Lose it and those values cannot be decrypted.

Recovery: restore the database → confirm migrations → start API and web → agents **reconnect
automatically** and cards fill within minutes (if storage was empty, details rebuild progressively).

### 4-0. Host credentials after a restore or a lost key

- **`BETTER_AUTH_SECRET` lost or changed.** The stored values cannot be decrypted. Each such
  credential shows `CREDENTIAL_UNREADABLE`; the others, and everything else, keep working. Enter the
  value again on each one: its name and hosts are still there. What hosts already have is not affected.
- **An older database restored.** The server goes back to the values and assignments of that day. A
  value replaced since then is the old one again, and a credential deleted since then is back.
  - A host that still has a newer value is sent nothing. Its credentials show
    `CREDENTIAL_HELD_UNKNOWN`, and one that this database does not know is listed as `unknown-…`. Enter
    again what was replaced and add again what was added, then send again to the host: what it has is
    replaced, or taken away where nothing here has it, and its CLIs are signed in again.
  - ⚠ **Not every host can be told.** One that has nothing newer is sent the old list as soon as it
    connects: its agent started again since (variables are in its memory alone), or all that changed was
    a deletion. So before the hosts can reach the server, revoke at the issuer what was deleted or
    replaced since then, and look through the list afterwards.
  - ⚠ **A sign-in is never noticed**: a host cannot say which one it has, so where nothing else stops it a
    sign-in replaced since then still reads "Applied" with the newer key on the host, until you send that
    credential again.
- **An agent that lost its list of files** (`<state directory>/credentials/.hosts/<host id>.json.damaged`
  is there) cannot say what the host has, and is sent its credentials like any other. A file of a
  credential withdrawn before that stays on the host and shows `CREDENTIAL_NO_ANSWER`: delete it by hand,
  then the `.damaged` file.
- **A copied dump** holds the values encrypted. Whoever has the dump and `BETTER_AUTH_SECRET` can
  read them, so keep the two in different places.

### 4-1. While PostgreSQL is unavailable

The API starts and keeps running while PostgreSQL cannot be reached, and recovers on its own when
the database returns. Nothing needs restarting.

- `/health` answers 200. `/health/ready` answers 503 and names the checks that are down, such as
  `One or more dependencies are unavailable: db, pdmux-schema`, so an orchestrator takes the API out
  of rotation without restarting it.
- pdmux opens its own database connection in the background and retries it with backoff (250 ms,
  doubling up to 5 s). Until that connection has checked the schema, every route that needs the
  database answers 503 `DATABASE_UNAVAILABLE` with `Retry-After: 1`. The agent kit download
  (`/agent-kit`) does not need the database and stays available.
- Agent and terminal WebSocket upgrades are refused with 503 `DATABASE_UNAVAILABLE`. An agent treats
  that as an ordinary failure and retries on its normal backoff (1 s, doubling up to 30 s), not on
  the longer schedule it uses for a refused token. An agent that is already connected stays
  connected and its terminals keep working; heartbeats and repository reports are dropped until the
  database answers again.
- The first connection also resumes file transfers: transfers interrupted by the previous process
  are marked paused, and the spool cleanup starts. This runs once per process and stops at shutdown.
- A request that reaches PostgreSQL after it stops answering fails with 503 within
  `DB_QUERY_TIMEOUT_MS` (10 s by default) for a query, or `DB_CONNECT_TIMEOUT_MS` for a new
  connection. A connection that timed out is closed instead of being reused.
- If the API reaches a database whose schema is behind the release when it starts, it still refuses
  to start (§1-2). If the database only becomes reachable later and its schema is behind,
  `pdmux-schema` stays down and the API keeps retrying, so running the migrations recovers it.

- When PostgreSQL stops or restarts under a running API or worker, or cuts a connection that nothing
  is using, the process goes on and opens new connections when it needs them. For each connection of
  Better Auth's pool that ended, the log has one line, `Database connection lost`, with the code
  (`57P01` for a server that was stopped, `ECONNRESET` for a connection that was cut) and a short
  sentence. What the API and the worker log about a failed database connection holds that code and
  sentence only. The migration step prints the driver's error, which names the address and port it
  could not reach.

The worker still needs PostgreSQL to start.

### 4-2. While Redis is unavailable

With the BullMQ job provider the API also starts and keeps running without Redis, and recovers on
its own when Redis returns.

- `/health/ready` answers 503 and names the Redis checks that are down: `jobs` (enqueueing and
  the schedules) and `events` with the Redis events provider.
- pdmux schedules its maintenance jobs (stale-host removal and metric retention) and the
  notification sweep on PodoKit's job queue, whose connection opens in the background and retries
  with the same backoff as the database. Each time it connects it applies the schedules again, so a
  Redis that restarted without its data gets them back. The log records the outage once, as
  `Dependency connection failed; retrying in the background` with `"dependency":"jobs"`, and the
  recovery as `Dependency connection restored`. The worker process runs the maintenance jobs; the
  first time a worker of this version starts it removes the repeats that earlier versions added
  for them, which would otherwise run each job twice.
- Enqueueing fails at once with 503 `JOBS_UNAVAILABLE` while Redis is unreachable, and within
  `REDIS_COMMAND_TIMEOUT_MS` (1 s by default) when Redis stops answering.
- The worker's BullMQ workers reconnect by themselves and process jobs again once Redis is back.

Measured against disposable PostgreSQL 16 and Redis 7.4 (`bun run test:redis-recovery`): the API
listened in 0.96 s from launch with Redis stopped, enqueueing answered 503 in 12 ms, readiness
returned 0.5 s after Redis started, and after Redis was replaced by an empty one the schedules were
back and the worker completed a job 0.5 s after readiness.

---

## 5. Common states

| Symptom | Where to look first |
|---|---|
| a card says "offline" | **whether the host was disabled** (in that state the server drops and refuses connections — just toggle it back on) · whether the token was revoked or rotated (`4003` or 401 in the agent log) · the agent process · the outbound firewall. `pdmux-agent doctor` |
| no card at all, but that machine's agent keeps restarting | **the host was deleted.** That machine's log shows one `4004 host deleted` followed by nothing but 401 (403 would mean disabled, not deleted). There is no toggle to undo it — **re-register**; see §2-5 |
| values show only `—` | that metric could not be measured (a failed measurement is null, not 0). Check the agent log |
| no token-budget row | that provider does not report that window, or the snapshot expired (a past reset is discarded). ⚠ The CLI may also have changed its format — the procedure for finding it again is [`USAGE-COLLECTION.md`](USAGE-COLLECTION.md) §4 |
| Claude says "no budget reported" while it runs | Claude Code reports its limits only to its status line, and the wrapper is not installed on that host. Run `pdmux-agent hooks install --provider claude` there, with the binary the service runs, and check with `hooks status --provider claude`. Numbers appear after Claude's next response. A row that is dimmed means Claude has not drawn its status line for two hours. [`USAGE-COLLECTION.md`](USAGE-COLLECTION.md) §2 |
| budgets appear but the host suddenly slows down | **the fallback may be running.** When the cheap path fails it pays in resources instead of data — `pgrep -P "$(pgrep -f 'pdmux-agent run')"` should be empty. [`USAGE-COLLECTION.md`](USAGE-COLLECTION.md) §3 |
| clicking an old commit says "collecting" | normal — it fills newest-first within the budget and will be filled on a later pass |
| remote branches are stale | normal — the collector **does not fetch** (not touching a working checkout is the premise) |
| a terminal is black | the session expired: log in again and reopen. Check the relay's refusal reason in the log |
| the audit log gets no new entries although terminals open | **auditing is off.** Turn on the audit log in the admin settings, or set `AUDIT_LOG_ENABLED=true` for the API and worker (the default until an administrator changes the setting). The switch covers every entry, terminal opens and closes included. Releases before `0.14.0` recorded terminals even while it was off, so a deployment that never turned it on goes quiet at that upgrade |
| every session or rejected agent shows the same private address | the gateway appends the address of the proxy in front of it instead of sending the client (§1-3) |
| `shell` opens but `session` does not | **the multiplexer was not found.** The agent runs under a service manager whose PATH is a few system directories, so something installed by hand with a package manager is invisible. It now also searches user and package-manager locations, so **upgrading to an agent with that fix resolves it**. Check it in the service's own environment: the `tmux` line of `env -i HOME="$HOME" PATH=/usr/bin:/bin pdmux-agent doctor` |
| `mux.missing` on the card, the picker offers no sessions | that host **genuinely has no multiplexer**. Installing one is the host owner's decision, so the product does not install it — install it and session targets return at the next heartbeat; until then `shell` is the answer (it ends with the connection) |
| `terminal limit reached (16)` in a pane | the agent's **concurrent PTY cap** (a guard protecting the host, `MAX_TERMINALS`). One screen tried to open more than 16, so reduce the pane count in the layout — this was the classic symptom back when the first screen auto-attached to all of a host's sessions (measured: `s15`–`s17` refused, 43 times in a day). If you genuinely need more, raise it with an agent option |
| `curl … /install.sh \| sh` ends silently | an auth gateway (§2-2) returned HTML, or that deployment has no published release. Run `curl -fsSL …/install.sh` **without the pipe and read the body** — even with nothing to install, a script comes back with 200 stating why (`curl -f` prints nothing on 4xx/5xx) |
| `SSL routines::wrong version number` during install | the scheme of the origin baked into the script differs from reality (§2-2). Check the proxy's `X-Forwarded-Proto`/`X-Forwarded-Host`, or state it with `--server` |
| every Agent column reads `unknown` | **no build is published for that platform.** Check that `bun run build:agent`'s output made it into the web image, and — in a split-image deployment — that the API sees the same tree via `AGENT_RELEASE_DIR` |
| the update button gives `NO_RESTART_SOURCE` | that host has no supervisor (§2-3) — a `--no-service` install, or an agent started by hand |
| an update fails with `SWAP_FAILED` or `EXE_NOT_WRITABLE` | the agent may not replace its own file. The file **and** its folder must belong to the account the service runs as: a file of root's in a folder of that account's is not enough where the kernel protects hard links (`fs.protected_hardlinks`). Correct it with `sudo chown <account> <file>`, then update that host by hand: the same version is not sent to it again automatically. Such a host does not hold the version back from the others |
| a `force` downgrade to an older agent answers 404 | **an image holds one agent version**, the one its commit declared, so the older directory was never in it ([`VERSIONING.md`](VERSIONING.md) §7-1). All four platforms of that one version *are* present — this is the version axis, not the platform axis. To go back, roll the deployment back to the release whose image carried it |
| an update ends `rolled back` | the new build did not complete a handshake within the grace period. The old binary was restored and is running, so **the host is fine**. The cause is in that build |
| **Listening ports** on the host detail page is empty | ⚠ **three situations produce a similar screen, and the screen distinguishes all three.** ① An agent from before this feature **reported nothing at all** (the screen says the agent is too old), and updating fills it. ② With a `listeners.unavailable` diagnostic, there is **no way to read them on that host**. ③ Neither of those means **there genuinely are no open ports**. Read the wording and the diagnostic first |
| a port you just opened is not listed | ① this list is **cached for 60 seconds** (querying it every heartbeat makes measuring cost more than what is measured — [`USAGE-COLLECTION.md`](USAGE-COLLECTION.md) §1). Wait one cycle. ② **A port already registered as a service is excluded from this table** — it is in the services table above. ③ It may be classified as a system or ephemeral port and folded away — expand "show N system and ephemeral ports" |
| `listeners.truncated` on the list | more ports are open than the contract carries. The overflow is **truncated** rather than dropped — without truncating, the whole heartbeat would be refused and the resource bars and session list would disappear with it. The diagnostic says how many were left out |
| refreshing still shows the old screen | check whether a cache header attached to the feed response (it must be `no-store`) |
| scrolling a coding agent's pane is slower than the pane beside it | ⚠ **the two panes are not doing the same thing, and the difference is measurable.** Ask the multiplexer: `tmux display-message -p -t <session> '#{alternate_on} #{mouse_any_flag} #{history_size}'`. A program on the ALTERNATE screen holding the mouse (`1 1`, and a history of almost nothing) owns its transcript — every scroll is a report it must read on its own render loop, and a busy one reads late. A program printing normally (`0 0`, a real history) is scrolled by the multiplexer itself, locally and instantly. Measured on one fleet: 58 lines behind the first kind, 987 behind the second. The dashboard paces itself to what the program can take and will not queue ahead of it, but it cannot make that program read sooner — `?gesture=1` shows the redraw wait per notch |
| Korean on a phone comes apart into letters | an older web build: up to 0.23.0 the terminal was sent each letter. Now each finished character is sent, and the one still being written is underlined at the cursor. If letters still arrive on a new build, the keyboard does something not recorded yet: [`IME_INPUT.md`](IME_INPUT.md) §3 has the snippet that records it |

---

## 6. Upgrading

- **The server**: hold new workflow runs back until the ones under way have ended (§1-2), migrate, then replace the
  containers. The protocol is additive, so **older agents keep connecting**. Pushing a release tag makes CI build both images, and a person approves the plan
  before it rolls out. There is a separate path for pushing local build output into a running container
  to check something during development, and that is **not a release** — the image tag is unchanged, so
  the deployment runs code that differs from its tag, and the status query reports that fact.
- **The agent**: a restart ends the workflow command the agent runs, so hold new runs back first (§1-2) when you update or
  restart agents by hand. The card's Agent column says which hosts are behind, and replacing them is done **from
  the dashboard** — no logging into the host. Roll one at a time (row menu → Update agent) or in a
  batch, and a batch **will not even start** without a canary already running that build, stopping at
  three concurrent or two failures. Each agent verifies the candidate before swapping and **rolls itself
  back** if it cannot connect within the grace period after.
  Release artifacts are produced by `bun run build:agent` and served by the web image. **If the API and
  web are deployed as separate images**, the API side must be given the same tree via
  `AGENT_RELEASE_DIR` — otherwise the server sees "no published build" and every host reads `unknown`.
  The two version lines and the CI checks: [`VERSIONING.md`](VERSIONING.md).
- **PodoKit**: `podo update` merges template improvements. `owned` files are untouched and only the
  fenced regions of `assembled` files are recomputed — edits elsewhere stay.
