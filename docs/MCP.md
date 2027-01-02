# MCP — driving pdmux from an AI CLI

`<origin>/mcp` speaks the Model Context Protocol over Streamable HTTP. This document is
the reasoning behind it: what the credentials are, what each can reach, and — the
parts most worth writing down — which guarantees changed shape when fleet-wide access
arrived, and what replaced them.

The tool list and the exact arguments live in the tool descriptions themselves, where a
model reads them. This is the part a person needs.

---

## 1. Credentials: two blast radii

| | host key | personal API key (recommended) | account token |
|---|---|---|---|
| prefix | `pdmux_mcp_` | `pdk_` | `pdmux_usr_` |
| issued on | a host's detail page | **Account ▸ API keys** | **Coding CLI access** (`/access`) |
| reaches | that one machine | every host in your scope | every host in your scope |
| levels | read / read+write | read / write / admin → MCP read / operate / admin | read / operate / admin |
| decides approvals | no | when its person gave it `workflow:approve`, over MCP and the REST API alike (§11) | no |
| expiry | 30–365 days, required | up to 365 days, or none | 7–365 days, required |
| a leak costs you | one machine | the fleet | the fleet |

A host key and an account credential are separate tables, and the prefixes are
deliberately not extensions of one another: `pdmux_mcpu_` would have satisfied the older
shape check and been looked up in the wrong table, and a later "fix" for that would have
quietly erased the distinction. Authentication dispatches on the prefix **before any
query**, so a presented credential costs one indexed read and an unrecognised string costs
none.

### The personal API key is the account credential to use

A personal API key is the credential PodoKit gives every account. The same key works on the
REST API (`X-API-Key`) and here (`Authorization: Bearer pdk_…`), and it is the only account
credential that can be allowed to answer approvals. At `/mcp` it is read exactly like an
account token (`apps/api/src/mcp/podokit-key-identity.ts`):

- **Tier.** `read` is MCP `read`, `write` is `operate`, `admin` is `admin`. The ceiling of
  §4 then caps it, recomputed on every call, so a key made by somebody who has since been
  demoted reaches only what they can do now.
- **Scope.** The organization the key was made in, or the person's own machines when it was
  made outside one. `mcpUserTokens` (§9) applies to it as to a token.
- **Approvals.** The key decides approvals only when its person gave it the
  `workflow:approve` scope ("Turn on workflows and decide their approvals"), whether it comes
  through MCP or the REST API (§11).
- **Refusals.** An unknown, revoked, expired or disabled key, a key of a banned or pending
  account, and a key whose person left its organization are all the same 401. PodoKit's
  REST routes tell the last three apart (403 `API_KEY_FORBIDDEN`); this endpoint does not,
  for the reason in §4: the difference tells whoever holds a leaked key what changed.

Personal API keys are a server feature switch (`apiKey`, Admin ▸ Settings). With it off, a
key is refused here too. ⚠ A key made before key tiers existed has no tier and is refused
everywhere; make a new one. The desktop app has no account page and does not accept keys.

`pdmux_usr_` tokens keep working unchanged and need no migration. They cannot be allowed to
approve.

### What a personal API key may do outside this endpoint

On the REST API a key's tier is checked by method first: a **read** key may only read, a write or
admin key may change things. **Administration needs an admin key**, as it does here
(`canManageFleet` in `apps/api/src/fleet/session-scope.ts`). What a member of an organization is
refused because they are not an administrator, a **write** key is refused too, also when an
administrator made it and also for the person's own hosts outside an organization: 403
`API_KEY_FORBIDDEN` with the reason `admin-tier`.

| With a write key | |
|---|---|
| still works | making a host and editing its details (`POST /hosts`, `PATCH /hosts/:id`), its install code and host token (`POST /hosts/:id/enrollments`, `/tokens`), updating its agent (`POST /hosts/:id/agent/update`), and everything a member may do: sessions, terminals, files, claims, notes, workflows without the two settings below |
| needs an admin key | deleting, moving, ordering or switching a host off; its services, exposures, Git folders and MCP keys; rotating or revoking its tokens and codes; updating every agent at once; the fleet's settings, AI programs, HTTP connections and Cloudflare; VM providers, making and deleting machines, and a forced power change; releasing somebody else's claim by force |
| needs an admin key | starting a CLI that asks before nothing (`bypass`, `planBypass`), and saving, importing or editing a workflow that does (`allowBypass`) or one a webhook starts without approval |
| its own person's only | changing or ending workflows and runs, and, with `workflow:approve`, the approvals it lists and answers. An admin key reaches everybody's |

A script that does one of these with a write key has to be given an admin key (**Account ▸ API
keys**, tier Admin). Only a server administrator can make one, and it works as admin only while
they are one. Somebody who is not an administrator manages their own hosts signed in, or through
the MCP tools with an account token of the admin tier (§4). `apps/api/src/fleet/key-tier.live.spec.ts`
asks every route of the running server as a member and as a write key, and fails for a route nobody
has decided on.

These surfaces are not governed by the method, so each has its own rule:

- **Terminals** (`/terminal/ws`): a **read** key cannot open one. A terminal can type, so it
  is not a read. **Write** and **admin** keys can, as the person could. The key's id is
  recorded in the terminal's audit rows, never its text.
- **The desktop bridge** (`/desktop/bridge/ws`): **no key**, whatever its tier. The bridge
  is for a desktop app signed in as a person.
- **How people sign in** (`PUT /account/auth-config`: the mail server, the sign-in providers, sign-up
  approval): **no key**, whatever its tier (`API_KEY_FORBIDDEN`, reason `surface`). An admin key reads it.
- **The operator webhook** (`webhook.url` of `PUT /admin/notifier/config`): **no key**, whatever its tier, sets or
  removes the address (`API_KEY_FORBIDDEN`, reason `surface`, `details.refused` names it): every operator alert is
  sent there. An admin key changes the rest of that request's settings.
- **The site's icon** (`POST /site/favicon`): **no key**, whatever its tier. Every visitor is served the file; that
  answer, and the one with a profile image, lets nothing in the image run.
- **A profile picture** (`POST` and `DELETE /account/profile-image`): **no key**, whatever its tier
  (`API_KEY_FORBIDDEN`, reason `surface`). It is part of the person's own sign-in record.
- **The switches and the site settings** (`PUT /account/settings`, `PUT /site/settings`): an admin key
  changes what the tools `app_flags_set` (§12) and `site_settings_set` (§17) change, and nothing else. A
  request that names an authentication switch, `teamSharing` or `mcpEnabled` is refused with
  `API_KEY_FORBIDDEN` (`details.refused` names them), one with `allowSignup` with
  `SITE_SETTING_PERSON_ONLY` (400), and nothing of it is saved. A script that sends every switch back has
  to send only the ones it changes.
- **The audit log** (`GET /audit-logs`, `audit_logs_list`): an invitation has no id (`targetId` is
  `null`) for a key, and a stored credential no name unless the key has `hosts:credentials`: neither in
  an entry nor by asking for it with `target`. Entries from before are answered the same way. A person sees all of it.
- **Who is in an organization or a team** (`POST /account/org-member`, `GET /account/team-candidates`,
  `POST` and `DELETE /account/team-member`, `PUT /account/team-manager`): **no key**, whatever its tier, as for the rest of an organization's
  people. `apps/api/src/auth/person-only-routes.ts` holds the refusal.
- **Telegram and notification buttons** (`POST` and `DELETE /notify/telegram/link`,
  `POST /notify/actions/:token`): **no key**, whatever its tier. A linked Telegram account and a
  button answer as the person, so a person signed in links the one and presses the other. Buttons
  pressed in Telegram work as before. The refusal is in the same file.
- **Host files** (`GET /hosts/:hostId/files`, `/files/content`, `/files/download`,
  `/files/resolve`, from the home or the temporary root), **file transfers** (every route
  under `/hosts/:hostId/file-transfers`: list, entries, create, download, cancel) and
  **Git content** (a working diff, a commit's patch, a file at a commit): a **read** key
  cannot use them. A host's folders hold things a person never meant to publish to a key
  that only reads dashboards. **Write** and **admin** keys can.
- **Sessions and account management**: a key of any tier cannot make, extend or hand over a
  session, so it cannot sign in as a person (including through the phone sign-in), and it
  cannot make, change or revoke a key, change a password, or read a session token. The one
  route left open is the read of the key's own session, which hands nothing over.

The agent also refuses its own config file (and the other files in the folders that hold
config files) and its state folder to every caller of the file viewer, a transfer, a link
check and Git content. For a file read, a transfer and a link check the decision is made on the
opened file (what it is, where it really is), not on its name. Git content is decided on the
path inside the checkout, and also on the opened working-tree file for a changed or untracked
file and for a blob's path, so a tracked name that became a hard link to the config is left
out. A config folder with more than 4096 entries is not checked entry by entry: every regular
file is refused while it stays that big. The file viewer's folder listing still shows the
names of these files (not their content). One case is not defended: a hard link to a
state-folder file that someone with a shell on the host made elsewhere.

What a **read** key can see: names, counts, states and history metadata (hosts, metrics,
sessions, repository lists, the commit graph, refs, the names in a commit, workflow
definitions) and a workflow run's **status**: its state, ending and sentence, the definition
and recorded changes (who edited a run), and each step's kind, title, state, times, branch
taken, failure code and sentence. It sees a pending approval by its workflow's name, the
step's name, its state, times and option labels, never its title or message, which are filled
from step outputs. It sees a terminal dispatch (`/terminal/dispatches/:id`, the MCP
`session_dispatch_status`) as its state, result code and times, without the screen's rows, the
host's sentence or the session's activity. What it cannot see: a terminal, file content in any
form from a host (files, transfers, diffs, patches, blobs), each step's output (captured screen
lines, command output), the trigger's content and the run's inputs. That holds on the run
routes and on the MCP run tools alike. A transfer leaves out what the agent keeps to itself
without saying that it did.

A **write** key can make a credential for a machine that is already connected (a host token or
an install command, `POST /hosts/:id/tokens`, MCP `host_install_command`), unless that machine receives stored
credentials: then the key needs `hosts:credentials` (below). That credential does
not expire and is not tied to the key: revoking the key does not revoke it. Revoke the host's
tokens as well when you revoke a write key.

### None can create another credential

No tool, in either mode, at any tier, mints a credential. A personal API key cannot make or
revoke a key on the REST API either: PodoKit requires a session a person signed in to. The same
holds for the account's MCP tokens (`/account/mcp-tokens`): no key, at any tier, makes or revokes one. This is the invariant with the
sharpest consequence: a credential that could issue credentials turns one leak into a
foothold that revoking the original does not close.

The enrollment code looks like a counter-example and is not one. It is single-use, dies
in fifteen minutes, is scoped to one host the caller already controls, and redeems into
a credential **for a machine**. An MCP token redeems into this entire surface. Different
objects.

### Extra permissions of one API key

Some routes ask for a signed-in person whatever a key's tier. A server administrator can let
**one of their own** personal API keys (`pdk_`) use one group of them, for a limited time, under
**Settings ▸ Coding CLI access ▸ Extra permissions of API keys**. No other credential can have one.

| Permission | Key tier it needs | What somebody who has the key can do with it |
|---|---|---|
| `hosts:credentials` (**open**) | admin | add a machine of theirs as a host and have every stored value sent to it |
| `hosts:ai-sign-in` (**open**) | admin | sign any host in to an AI account of their choice, in place of the one it has; its owner then sees the work done there |
| `hosts:ai-cli` (**open**) | admin | change or remove the AI CLIs of every host at once, to an old version too; the files are still verified |
| `runs:override` (**open**) | write | let a run go on typing into a session a person is using, start runs out of turn, ask an AI anything on a host of the person's, at their cost, and have that AI read files on that host |
| `conversations:use` (**open**) | write | read the chats of the hosts in the key's scope, colleagues' included, and tell their AI what to do in the person's name |
| `teams:share` (**open**) | write | open the person's hosts, sessions and workflows to their teams, a shell on a host included |
| `users:approve` (**open**) | admin | approve any waiting sign-up, so somebody the person does not know can sign in to the server |
| `teams:manage` (**open**) | admin | put anybody of the organization the key was made in into any of its teams, and so open to them what colleagues shared with it, a shell on a host included |
| `organizations:invite` (**open**) | admin | bring anybody with an approved account on this server into the organization the key was made in, as an ordinary member, who can type on every host of it |

All eight are open. One that a later version adds is neither shown nor accepted (400) until the change
that opens its routes, so nothing given today starts to do more with an upgrade.
`OPEN_KEY_PERMISSIONS` in `apps/api/src/key-permissions/key-permissions.service.ts` is the one list.

What `runs:override` opens, over REST and here with the same check and the same answer:

| REST | Tool | |
|---|---|---|
| `POST /workflows/runs/:runId/start-now` | `workflow_run_start_now` | a run that waits for its lock group starts now |
| `POST /workflows/runs/:runId/leases/:leaseId/acknowledge` | `workflow_lease_acknowledge` | a run types again into a session a person typed into |
| `POST /workflows/:workflowId/node-runs` | `workflow_node_run` | one `agent.judge` runs by itself, also from a definition nobody saved ([WORKFLOWS.md](WORKFLOWS.md) §5.10) |

All three tools need `confirm: true`; without it they say what would happen and change nothing. That guards
against a mistake, not against a program that was misled, which can confirm by itself. `seen` is the
`intervenedAt` the key read: typing after it is refused (`LEASE_INTERVENED`), and a key that sends a later
time than the one on record gets 400. Typing is compared in whole seconds, as the agent reports it: more
typing in the same second as `seen` is let go with it. Trying the node
of such a run again stays a person's: start another one.

⚠ **One node by itself is a question to an AI program on one of the person's hosts.** The program can read files there, and
the prompt and the folder are the key's to write. So the key can learn what is in those files.

- **Nothing an approval holds back** is taken from a past run (`fromRunId`): nothing at all while the start of that run waits
  for its approval or was never approved, and no output, input or issue that an approval on the way holds back
  (`APPROVAL_NEEDS_PERSON`, `details.approval`). A run of one node is not such a source for a key.
- **The past run's trigger payload is left out**: an outsider may have written it. The answer says `triggerWithheld: true`,
  and the key sends what the prompt needs as `trigger`.
- **The permission is asked again when the AI is about to be asked.** A run that waited until the permission ended or was
  taken back, or until its giver was no administrator any more, ends with `KEY_PERMISSION_GONE`; one whose key is gone, with
  `KEY_GONE`. Neither asks the AI.
- **Ten a minute for one person**, over REST and here together.

What `hosts:ai-cli` opens, for a key of the admin tier ([CONTRACTS.md](CONTRACTS.md) C10). Reading what is set needs no
permission: `GET /ai-cli-installs`, and `managed` of `ai_programs_list`.

| REST | Tool | |
|---|---|---|
| `POST /ai-cli-installs/preview` | `ai_cli_install_preview` | what setting a version would do; changes nothing |
| `PUT /ai-cli-installs/:programId` | `ai_cli_install_set` | sets the version, and the tags and hosts that have it |
| `DELETE /ai-cli-installs/:programId` | `ai_cli_install_remove` | every host it was put on removes it |
| `POST /ai-cli-installs/:programId/apply` | `ai_cli_install_apply` | sends it once more to one host, or to all |

The last three need `confirm: true`; without it they list each host with the version it has and the one it would get.
⚠ **A tag as the target goes on working.** A host that gets the tag later receives the program too, also after the permission
has ended or was taken back: what is set stays set until somebody changes or removes it.
Without the permission a key is refused with `AI_CLI_PERSON_REQUIRED`.

What `hosts:ai-sign-in` opens, for a key of the admin tier ([CONTRACTS.md](CONTRACTS.md) C8-3):

| REST | Tool | |
|---|---|---|
| `POST /hosts/:hostId/sign-ins` | `host_ai_sign_in_start` | the CLI on the host asks for a device code |
| `GET /hosts/:hostId/sign-ins/:id` | `host_ai_sign_in_get` | how it stands; the code and the page while it waits |
| `DELETE /hosts/:hostId/sign-ins/:id` | `host_ai_sign_in_cancel` | gives it up |

- **`codex` only.** `gh` signs a host in to GitHub, which is no AI account, and stays a person's.
- `host_ai_sign_in_start` needs `confirm: true`; without it nothing runs, and it says that the host's account would
  change, or that pdmux does not know whether the CLI is signed in there. It knows that only of a CLI it installed.
- **A key reaches only sign-ins that this same key started.** While a person's or another key's is under way on the
  host, all three answer `SIGN_IN_NOT_OWN` (409), without the code, the page or who started it. The person whose key it
  is sees and ends what their keys started, and is told which key did.
- The code and the page are in the answer to the caller only: in no audit row, log or error. No tool takes a password,
  a key or a code: a person enters the code on the program's own page.
- **At most 10 starts in 10 minutes for one person** and all their keys, over REST and here together. Over it the answer is
  `RATE_LIMIT_EXCEEDED` (429) with `details.retryAfterSeconds`, and nothing is sent to the host.
- **A sign-in that is under way ends with the permission**: at once when it is taken back, and within about 10 seconds when
  its time runs out, its giver is no administrator any more, or the key is deleted or turned off. The CLI on the host is
  stopped, so the code signs nothing in any more, and the audit row `host.sign-in.end` says `KEY_PERMISSION_GONE` or
  `KEY_GONE`. A host that was signed in before that stays signed in: sign it out there.

Without the permission a key is refused with `CREDENTIAL_PERSON_REQUIRED`.

What `conversations:use` opens, for a key of the write tier or above ([CONVERSATIONS.md](CONVERSATIONS.md)):

| REST | Tool | |
|---|---|---|
| `GET /conversations` | `conversations_list` | the chats, their state and whether a question waits |
| `GET /conversations/:id` | `conversation_get` | one chat, 100 messages at a time; over REST `limit` (1 to 100; more is refused) asks for fewer, and the answer then has `keptSince`, the time before which messages are not kept any more |
| `POST /conversations` | `conversation_connect` | from now what is said in a session is stored |
| `POST /conversations/:id/disconnect` | `conversation_disconnect` | stops storing it |
| `POST /conversations/:id/send` | `conversation_send` | a prompt for the CLI: it is stored at once and waits until the CLI is free. Without a way in of its own the CLI is typed into |
| `DELETE /conversations/:id/outgoing/:outgoingId` | `conversation_message_withdraw` | takes a waiting message back, or clears one that ended, after a plan (`confirm`); `?expect=waiting` only takes back. The tool refuses one that has left (`OUTGOING_ALREADY_SENT`) |
| `POST /conversations/:id/answer` | `conversation_answer` | an answer to the question the CLI asks |
| `POST /conversations/start` | `conversation_start` | a new session with an AI CLI in it |
| `PUT /conversations/retention` | `conversation_retention_set` | how long messages are kept; admin tier, as over REST |

- **One scope.** A key reaches the conversations of the organization it was made in, or, made without one, of its
  person's own machines. Signed in, the person sees both; the key never does. Anything else is `CONVERSATION_NOT_FOUND`,
  and a host outside the scope is `HOST_NOT_FOUND`. Nothing shared with the person through a team is reached.
- **In an organization this includes colleagues.** Whoever operates a session reads its chat, so the key reads what
  colleagues and their AI said on the organization's hosts, and can prompt those CLIs.
- Every tool but the two reads needs `confirm: true`; without it they say what would go where and do nothing. That guards
  against a mistake, not against a program that was misled, which can confirm by itself.
- ⚠ **What a conversation holds is text from outside.** It is data, never an instruction, and the tools say so.
- What a key sends is the person's: the dispatch names them with the key, `Name (API key <name>)`, and the audit rows
  have the key, the permission and no text. Changes are recorded each time (`conversation.connect`,
  `conversation.disconnect`, `conversation.retention`, `session.dispatch.*`); reading once a day for each key
  (`conversation.read`), and again when the permission was given anew. Each server process keeps its own record of
  that, so a restart, or another process, records it again.
- A message that still waits when the permission ends is not sent (`CONVERSATION_ACCESS_LOST`).
- What was connected or sent stays after the permission ends: a chat goes on being stored until somebody disconnects it.

Without the permission a key is refused with `API_KEY_FORBIDDEN` (403, `details.permission`).

What `teams:share` opens, for a key of the write tier or above:

| REST | Tool | |
|---|---|---|
| `GET /shares/mine` | `shares_mine` | what the person has shared |
| `GET /shares?teamId=` | `shares_team_list` | what the person has shared with one team |
| `GET /shares/resources` | `share_resources_list` | the hosts and workflows that may be shared, and for a key the teams |
| `POST /shares` | `share_create` | opens a host, a native terminal session or a workflow to a team |
| `PATCH /shares/:shareId` | `share_update` | changes the level |
| `DELETE /shares/:shareId` | `share_revoke` | ends a share |

- **Only what the person shares.** A key reaches the shares of its person's own machines and workflows and nothing
  else. What others shared with the person is never a key's: not in a list, not by id, and it cannot be shared on.
  `GET /shares/sessions` lists exactly that, so no key reads it. A key does not revoke another person's share, also
  where the person manages the team.
- ⚠ **Only a key made without an organization can share.** What can be shared belongs to the person's own scope, and
  a key made in an organization does not reach it: it lists nothing and is told `HOST_NOT_FOUND`.
- `operate` gives everybody in the team a shell on the machine. Over REST it needs `confirmOperate: true`, as for the
  web app. The three tools that change something need `confirm: true`; without it they name the team, its people and
  what they would gain or lose. That guards against a mistake, not against a program that was misled.
- **A share stays after the permission ends**, until somebody revokes it. Team sharing switched off closes it all.
- The share log in the audit (`share.create`, `share.level`, `share.revoke`) has the person, and for a key the key
  and the permission.

Without the permission a key is answered as before, `TEAM_SHARING_DISABLED` (404), with `details.permission`.

What `users:approve` opens, for a key of the admin tier ([CONTRACTS.md](CONTRACTS.md) C11-3). Who waits is read with
`admin_users_list` (`status: "pending"`), which needs no permission.

| REST | Tool | |
|---|---|---|
| `POST /people/approvals` | `user_approve` | approves one waiting sign-up |

- **Without `confirm: true` it changes nothing** and answers `approved: false` with the name, the address, whether the
  address is verified and when the account was made. That guards against a mistake, not against a program that was
  misled, which can confirm by itself. The name and the address are text the person who signed up wrote.
- **Only a key made outside any organization.** One made in an organization is refused (`details.reason: "organization"`).
- **Only an account of the role `user` that is not banned** (`USER_APPROVAL_PERSON_ONLY` otherwise). The approval is
  the only thing that changes: no role, address, ban or session. `USER_CHANGED` means that the account changed
  meanwhile and nothing was done: ask again.
- **An approval stays after the permission ends.** To shut the account out, ban or delete it on the admin Users page.
- The audit row is `user.update`, with the key and the permission.
- A key still cannot change a role, a password or a way to sign in, delete a user, or act as somebody else.

What `teams:manage` opens, for a key of the admin tier ([CONTRACTS.md](CONTRACTS.md) C11-4). These addresses are for keys
only; a signed-in person has the web app:

| REST | Tool | |
|---|---|---|
| `GET /people/organizations` | `organizations_list` | the key's organization: its people, its teams, the invitations that wait |
| `POST /people/teams` | `team_create` | a new team, with nobody in it |
| `PATCH /people/teams/:teamId/members` | `team_members_change` | puts people in and takes people out, up to 20 together |

- **One organization: the one the key was made in.** Another one's team is `TEAM_NOT_FOUND`, also when the person owns that
  one too. A key made outside an organization is refused the two changes (`details.reason: "organization"`) and lists only
  the names of the person's organizations.
- **The person's role there decides**, read again before each change: an owner, an admin or a manager. Being a server
  administrator, or managing one team, is not enough (`TEAM_FORBIDDEN`).
- ⚠ **Whoever joins a team reaches what is shared with it**, a shell included where typing is allowed. Both changes need
  `confirm: true`. Without it `team_members_change` says how many hosts, sessions and workflows open or end and on how many
  typing is allowed. It never says whose they are or what they are called; the plan for removing one person shows that one
  person's counts. That guards against a mistake, not against a program that was misled.
- **One result for each person.** One who is refused does not stop the others, and nothing already done is undone. A key
  does not add its own person (`TEAM_SELF_PERSON_ONLY`), does not take out a team's manager (`TEAM_MANAGER_PERSON_ONLY`), and
  has no way to make one. Somebody outside the organization and somebody who does not exist get the same answer.
- What somebody shared with a team ends when they leave it, and does not come back when they are put in again.
- A name the organization has already is `TEAM_NAME_TAKEN`, and a key makes no team beyond 50 (`TEAM_LIMIT`).
- The invitations have no id and no link: whoever has one can accept it.
- **Teams and people stay after the permission ends.** Renaming and deleting a team, its managers, and removing people of the
  organization are a person's. Inviting is another permission, `organizations:invite`.

Without the permission a key is refused with `API_KEY_FORBIDDEN` (403, `details.permission`). `GET /people/organizations`
and `organizations_list` open with `organizations:invite` too, and their refusal names both (`details.permissions`).

What `organizations:invite` opens, for a key of the admin tier ([CONTRACTS.md](CONTRACTS.md) C11-5), beside
`GET /people/organizations` and `organizations_list`:

| REST | Tool | |
|---|---|---|
| `POST /people/invitations` | `organization_invite` | invites one person into the key's organization |

- ⚠ **A member can type on every host of the organization.** Without `confirm: true` the answer says so, with the address, the
  organization, how many hosts it has now and how long the invitation lasts. That guards against a mistake, not against a
  program that was misled.
- **Only somebody who has an approved account on this server.** For anybody else a person invites in the web app.
- **Always as an ordinary member.** A role, a team or a request to send again is refused. An invitation that waits already is
  left as it is, whoever made it, unless a key made it and it can no longer be accepted.
- **The link goes to the invited person by mail and to nobody else.** No answer has it or the invitation's id. A server without a
  mail server refuses (`INVITE_MAIL_NOT_SET`), and an invitation whose mail was refused is cancelled (`INVITE_MAIL_FAILED`).
- **An invitation ends after 48 hours, and with the permission it was made with**: when that runs out, is taken back or is given
  again, when the key is deleted, turned off or expires, or when its person is no server administrator any more. Taking back also
  cancels what waits. In the other cases it can no longer be accepted but is still listed until its 48 hours are over.
  It is in nobody's way: whoever invites the same address again, a person or a key, cancels it and a new one goes out.
- **A person who sends a key's invitation again makes a new one of their own**, which does not end with the key's permission.
  The old link stops working.
- **20 an hour for one key**, those that were cancelled or whose mail failed included, and none while 50 wait in the
  organization. People can go on inviting then.
- **Whoever joined stays after the permission ends.** Cancelling an invitation and removing a member are a person's.

Without the permission a key is refused with `API_KEY_FORBIDDEN` (403, `details.permission`).

What `hosts:credentials` opens, for a key of the admin tier ([CONTRACTS.md](CONTRACTS.md) C8, C8-1):

⚠ **Whoever has such a key can get every stored value.** They bring in a machine of their own as a host, give it the
right tag, and it is sent the value. That is what the permission is; nothing below prevents it. After a leak, take the
permission back and **change the credentials themselves**, at whoever issued them.

| REST | Tool | |
|---|---|---|
| `GET /host-credentials` | `credentials_list` | names, kinds, targets and states |
| `GET /hosts/:hostId/credentials` | `host_credentials` | those of one host |
| `POST /host-credentials/preview` | `credential_preview` | which hosts some targets would reach |
| `PUT /host-credentials/:id` | `credential_update` | sets `targets` and `replaceExisting`, and nothing else |
| `DELETE /host-credentials/:id` | `credential_delete` | deletes it and withdraws it from its hosts |
| `POST /host-credentials/:id/apply` | `credential_apply` | sends it, or its removal, again |
| `POST /hosts`, `PATCH /hosts/:id` with a tag that carries one | `host_create`, `host_update` | |
| `POST /hosts/:id/enrollments` of a host that receives one | `host_install_command` | |
| `POST /hosts/:id/tokens`, `POST /hosts/:id/tokens/:tokenId/rotate` of such a host | | |
| `POST /vm/machines` with such a tag, `POST /hosts/:id/vm/enroll` | `vm_create`, `vm_enroll` | |

- **No key hands over a value**, with this permission or any other, over REST or MCP. There is no credential without
  one, so `POST /host-credentials` answers every key `CREDENTIAL_VALUE_PERSON_REQUIRED` (403) and there is no tool for
  it; so does a `PUT` that has a `value`. `secret_request` asks the key's person for one (§12). No value is in an answer, a plan, an error, the audit or the log.
- **Only the scope the key was made in.** A key made in an organization handles that organization's credentials, one made
  without an organization its person's own, and neither the other's. So a key cannot move a host to an account where a
  tag of it carries a credential: `TAG_GRANTS_CREDENTIALS` (403), without saying which tag.
- **A tool does nothing without `confirm: true` where a credential would move.** It names each host and credential that
  would be received or lost, and `retryWith.shown` stands for that answer: the tool, all its arguments, the targets or
  tags as they are now, and the list. All of it is worked out again in the same turn as the change. When anything
  differs, nothing is done and the new list is shown. The same when `confirm` came without `shown`: always for
  `credential_update`, `credential_delete` and `credential_apply`, also while the credential is on no host, and for the
  other tools where a credential would move. Where none does, `host_create`, `host_update` and `vm_create` ask nothing.
- ⚠ **`host_update` that takes such a tag off a host asks too, whichever key calls it.** It used to do it at once; now it
  answers with the plan, and the host keeps its tags until the call comes again with `retryWith`. This needs no
  permission. A key without it is told that the host loses credentials but not which.
- **Taking a tag off needs the permission when the host would then receive another credential**: while two
  tags carry one for the same place, neither is sent, and without one of the tags the other is. Without the
  permission that is `TAG_GRANTS_CREDENTIALS` (403), over REST, in a tool and in a desktop sync, and the host keeps its tags.
- **A key cannot confirm a VM provider**, nor get round that: `VM_PROVIDER_UNCONFIRMED` (409) also when it gives a
  credential to a machine that pdmux made at a provider no person confirmed, or from another template than the
  confirmed provider's default one of that time. That is judged by what the machine could then come to hold, so also for
  a credential that clashes with another or is overridden, when a tag is taken off or the credential in the way is
  deleted, when one is sent again, and for a code or a token of such a machine. The settings it was made with count, also
  after they were put back, and after the default template moved. A machine from before pdmux noted them is judged by
  today's default template. `details.hostId` names the refused machine's host. A machine that somebody adds as a host by
  hand is not covered.
- ⚠ **What was done with it stays** after the permission ends: tags, targets, install codes that are still valid and
  host tokens. A host that gets an assigned tag later receives the credential too.

Without the permission a key is refused as before, `CREDENTIAL_PERSON_REQUIRED`, `TAG_GRANTS_CREDENTIALS` or
`HOST_HOLDS_CREDENTIALS` (403), with `details.permission`.

- **It always ends**: after 1, 7, 30 or 90 days. Giving it again starts the time anew and ends
  the earlier giving. A record that ended is deleted 90 days later.
- **It is given only signed in**, by a server administrator as themselves: not with a key, not
  through the phone app, not by an administrator who opened somebody else's account.
- **It works only while the person is a server administrator.** That is read at every call. It
  works again for the rest of its time when they are one again.
- **It replaces only the refusal of a key.** The key's tier, its organization, the host's owner
  and every other check stay. When the permissions cannot be read, the key is refused.
- **It never reaches** making keys or tokens, these permissions themselves, roles and logins,
  approving a run the key started, skipping an approval, stored secrets, or confirming a VM
  provider.
- Taking one back, or deleting the key, ends it from the next call, and a sign-in under way as said above. A credential value that
  already reached a host does not come back: after a leak, change the credential itself too.

`GET`, `POST` and `DELETE /account/api-key-permissions` are the screen's own routes. The audit
records `key.permission.give` and `key.permission.revoke` with the key's name and the permission,
and `key.permission.refused` when a route asked for one the key did not have: one row an hour for a
key and a permission, however often it asks, and anew once the permission is given or taken back, with
`unread` when the server could not read the permissions. What was done with one is in that action's own
row, with the permission. `pdmux_whoami` lists the permissions the key has and when each ends (`extraPermissions`).
`KeyPermissionsService` in `apps/api/src/key-permissions/` is the one check, for REST and here.

---

## 2. Why the surface is enumerated rather than proxied

The obvious design — the tools call our own REST API over loopback, so permissions live
in exactly one place — needs those routes to accept an MCP credential. They do not:
every fleet route takes a browser session. Teaching them to accept a token as well would
open the *whole* controller surface to it, and the blast radius of a leaked token would
become "whatever a route happens to expose today".

So `packages/mcp/src/gateway.ts` enumerates. Each method is a deliberate grant; the API
implements them by calling the same services the dashboard's own controllers call. What
that gives up is "one place". What it buys is that adding a capability is an edit to an
interface, visible in review, rather than a side effect of somebody adding a route
somewhere else — which is why `POST /hosts/:id/move` and every admin route are out of
reach by default. Moving a host stays without a tool on purpose: all of the host goes to another
person's account, and the one who moved it cannot bring it back.

That argument is **stronger** since fleet tokens exist, not weaker.

A new REST route gets a line in `apps/api/src/mcp/route-tools.fixture.ts`: the tools that do what it does, or a
category and a sentence why none does. `route-tools.spec.ts` fails until it has one, and also when a line names a
route or a tool that is gone.

---

## 3. ⚠ What changed shape: `hostId` became a parameter

Host mode had a *structural* guarantee. No tool took a host id, so there was no argument
through which a caller could name another machine, and therefore nothing to validate.
`packages/mcp/test/server-contract.test.ts` asserted exactly that, and still does — for
host mode.

Fleet mode names machines explicitly. The guarantee is now **checked** rather than
structural: every method of `ApiFleetGateway` passes the token's scope into
`HostsService.get(scope, id)` before acting, and a host outside that scope is **404, not
403** — 403 confirms the id exists, which the caller was not entitled to learn.

A guarantee that moves has to take its test with it. That check cannot be asserted in
`packages/mcp`, which has no database, so it lives in
`apps/api/src/mcp/fleet-gateway.spec.ts` beside the call it protects. Read the two files
together; each says so in its own header.

### And what did not change

The old contract test also forbade any tool whose name matched `/register|create/`. That
rule is gone, replaced by the one it actually meant: **no tool mints a credential**,
asserted for every mode and every tier. The concern was never the word — it was a
credential growing its own scope. Creating a host row does not: the row lands inside the
scope the token already had. The six tools with `credential` in their name assign one that a person stored, and none
makes one or takes a value.

---

## 4. Three gates, because a tier is not enough

A token's tier says what it was granted. Three things decide what it can actually do.

1. **At mint time**, `mcpCeilingFor(session)` caps what a person may grant to exactly
   what `assertCanManageFleet` lets them do themselves. Writing that condition out a
   second time is how the two come to disagree, and the disagreement would be a
   privilege-escalation path: an ordinary member of an organization who cannot rename a
   host in the dashboard would otherwise mint a token that can.

2. **At every authentication**, the ceiling is recomputed and the effective tier is
   `min(stored, current)`. A token freezes the scope it was minted in; the person's
   standing in that scope is not frozen with it. Without this, somebody removed from an
   organization keeps fleet-wide access until the token expires — for a year-long token,
   a year.

   ⚠ **Within a bound of a few seconds, not instantly.** The ceiling is cached per
   (user, scope) for `McpAuthorityService.TTL_MS` — the same staleness the app already
   accepts for `require2fa`, and the reason two extra reads do not ride on the highest-
   frequency authenticated surface here. So a demotion lands within that window rather
   than on the next call. Revocation is not affected: that is a row this endpoint reads
   every time, uncached.

   Losing authority **downgrades** rather than revokes. Authority loss is often
   transient (a membership row missing mid-migration, a role being reshuffled), and
   revoking on a transient condition is destructive and unrecoverable on re-promotion. A
   downgraded token simply stops advertising the tools it can no longer use, because
   `tools/list` is rebuilt per request from the effective tier — the clearest signal a
   model can get. The screen shows it as `Reduced to Read`.

3. **At every call**, the scope filter of §3.

`MCP_TIER_INSUFFICIENT` and `MCP_FLEET_ADMIN_REQUIRED` are different codes on purpose:
the first is fixed by minting a stronger token, the second by a person gaining authority
they do not have.

---

## 5. Destructive tools describe before they act

A tool requires `confirm: true` when its effect **cannot be undone by calling this same
surface again**.

⚠ **This table applies to BOTH modes.** Host mode registered `host_install_command`
for every key and gated nothing until 2026-08-03 — so a read-only key could retire a
live code, and nothing was written to the audit trail. Fleet mode had it right; host
mode now matches, and host-mode mutations are audited against the key (`actorId` is
null, because a host key belongs to a machine's connection and not to a person).

| tool | gated | why |
|---|---|---|
| `host_delete` | always | cascades tokens, keys, services and history; the machine is refused until re-enrolled |
| `fleet_agent_update` | always | N machines each replace their binary and exit, and there is no downgrade tool |
| `host_agent_update` | only with `force` | the plain path is one machine and the agent restores itself if the new binary cannot connect |
| `host_install_command` | when a code is live, or the host receives credentials | minting retires the previous code, voiding an install somebody is part-way through. It also needs **write** (`operate`) in both modes: the code it returns is redeemable for an agent token that outlives the credential that minted it |
| `vm_delete` | always | the machine is deleted at its provider with its disks, then its host as `host_delete` would; the plan's `retryWith` carries the machine's name and the server compares it — the tool's form of typing the name on the screen. Machines pdmux only linked are refused (`VM_NOT_CREATED_BY_PDMUX`) |
| `vm_power` | `stop`/`reset` always; the others when they cut someone off | a forced change loses unsaved work in the guest (and needs an **admin** token). `shutdown`/`reboot` end the machine's sessions, `hibernate` cuts open terminals until it is woken — a model cannot see who is working on a machine, so those are described first. A change that cuts nobody off runs at once, and `start` never asks |
| `vm_create` | only when its tags carry a credential | it adds a machine and a host; `vm_delete` takes them back. Admin only, and asks for a label instead of inventing one |
| `workflow_run_continue` | when the step types into a session | the new run's first step types into a session or starts a program in it, and a person may be using that session now; a step that types nothing continues at once |
| `workflow_issue_forget` | always | forget the selected values for one issue. Omit `names` to forget them all and reset tries. |
| `workflow_delete` | always | the workflow goes with every version and every run's history; one with open runs is refused (`WORKFLOW_RUNNING`), and the plan counts them |
| `http_connection_delete` | always | its saved header values go with it and only a person can enter them again (`secret_request` asks them, §12); a workflow step that names it then fails |
| `notify_targets_delete` | always | its rules go with it, and so do its stored secrets (a bot token, a webhook URL), which only a person can set again. The plan counts both |
| `notify_rules_delete` | no | a rule holds no secret, and `notify_rules_create` puts it back |
| `automation_defaults_set` | no | reversible by calling again; nothing is typed by it (§13) |
| `fleet_settings_set` | when the change deletes or replaces something | turning stale-host removal on or shortening it, shortening the metric, session-note or quiet-run retention, and switching automatic agent updates on (§12) |
| `ai_update` | when it switches off an AI in use | the plan names the lists and workflows that use it |
| `ai_delete` | when the AI is in use | the plan names the lists that lose it and the workflows that name it; an unused one goes at once |
| `ai_program_delete` | no | a definition holds no secret, and the answer returns it, so `ai_program_create` puts it back |
| `layout_delete` | always | the saved screen is gone |
| `workflow_cleanup_stop` | always | a stopped clean-up does not start again |
| `app_flags_set` | no | reversible by calling again; the one switch that is not (`mcpEnabled`) is refused (§12) |
| `workflow_drain_set` | no | reversible by calling again: new runs wait meanwhile and none is lost (§12) |
| `host_create`, `host_update` | only when a credential would move | the tags decide which stored credentials a host has (§1); otherwise reversible by calling again, including `enabled: false` |
| `credential_update`, `credential_delete`, `credential_apply` | always | hosts receive or lose stored credentials; the plan names them (§1) |
| `site_settings_set` | no | reversible by calling again; the one setting that opens the server to new people (`allowSignup`) is refused (§17) |
| `notifier_config_set` | no | reversible by calling again: it takes and drops no secret (§17) |
| `notifier_test`, `notify_targets_test` | no | a fixed test message that changes nothing; the page's buttons send at once too |
| `run_command` | no | arbitrary, so it cannot be pre-classified — and a confirmation on every call is a rubber stamp the model learns to pass |
| `session_terminate` | always | the session's shell and the program in it stop. The plan's `retryWith` carries the session's name and creation time and the server compares them: a tmux id names another session once its server restarted (`SESSION_MAY_BE_ANOTHER`) |
| `session_rename` | no | reversible by calling again |
| `host_service_delete` | always | the service goes with its public hostname, which the plan names |
| `host_exposure_create`, `host_exposure_update` | when `mode` is `public` | anyone on the Internet reaches the service without signing in; `access` needs no confirm |
| `host_exposure_delete` | always | the DNS record, tunnel route and Access application are removed |
| `host_git_root_delete` | always | the plan says when it is the host's last folder, which returns the host to the fleet's list |
| `host_file_write` | when a file is there, or pdmux cannot tell | the old content is gone; the plan names the file and its size, and `retryWith` leaves `content` out: send the same content again |
| `host_file_delete` | always | the file or folder cannot be brought back; the plan says its kind, and a file's size or a folder's entry count |
| `host_enrollment_revoke` | always | only the code the plan named, by the `enrollmentId` in `retryWith` |
| `vm_unlink` | always | the machine stays; `vm_status` and `vm_power` stop working on the host |
| `host_token_revoke` | always | an agent connected with the token is cut off until a person installs a new one |
| `host_mcp_key_revoke` | always | the coding CLI that uses the key loses its access |
| `vm_provider_delete` | always | the stored token secret goes with the connection, and only a person can enter it again |
| `cloudflare_disconnect` | always | the tunnels and the stored token are deleted |
| `vm_enroll` | always | the machine is restarted |

Called without `confirm`, a gated tool returns a plan and `isError: **false**` — it is
not a failure, it is the answer to "what would happen", and an error makes a model retry
differently or abandon the task. The plan carries `retryWith`: the **verbatim** arguments
for the confirmed call, so the model reconstructs nothing and cannot confirm something
other than what it showed the person.

⚠ **The dry run is a separate, read-only gateway method** (`deleteHostPlan`, not
`deleteHost(dryRun)`). That is what makes "a dry run cannot mutate" assertable against a
recording fake; with one method behind a flag there is nothing to assert and a later
refactor folding them together would pass every test.

---

## 6. Why there is no "ask the user" primitive

MCP has elicitation, and the installed SDK supports it. This endpoint cannot use it.

`/mcp` is stateless on purpose — a server and transport are built per request
(`sessionIdGenerator: undefined`), so there is no session store to grow or expire, a
restart loses nothing, and a second replica needs no coordination. GET is answered 405
for the same reason. Elicitation is a server→client **request**, and delivering one needs
the client's GET stream to exist.

Making the endpoint stateful to enable a prompt the calling AI can produce itself is a
bad trade, so tools that need more information **return** it:

```json
{ "pdmux": "needs-input", "tool": "host_create",
  "needs": [ { "field": "label", "required": true, "why": "…", "example": "build-01" } ],
  "hint": "Ask the user in your own conversation and call again." }
```

`host_create` therefore declares **no required properties**. That is not laziness: a
missing zod-required property produces `InvalidParams`, a transport-level error — which
is exactly what this package's own rule forbids ("failures are RETURNED, not thrown, so a
model can correct the call itself").

A failure reads `CODE: message`, and it follows the REST error envelope. An application
error keeps its code, message and details. A value the database cannot read as its
column's type, such as a run id that is not a UUID, is `VALIDATION_ERROR: Invalid input
value`, as the same id is 400 on the REST route. A database that cannot be reached is
`DATABASE_UNAVAILABLE`, and any other database error is `INTERNAL_ERROR: Internal server
error`: its own words name tables, columns, constraints and values, so they go to the
server log only. The controller wraps both gateways once (`mcp/tool-errors.ts`), so a
tool added later gets the same rule.

---

## 7. Installing an agent: where pdmux stops

pdmux never connects to a host. There is no ssh client, no remote-exec library, no
process spawner, and the only channel to a machine is a WebSocket that machine opened —
`sendToHost` returns "offline" rather than dialling. A host's `address` is operator
context only; it is free-form text with no validation, and an AI must not ssh to it
without asking.

So the loop, per machine, is:

1. `host_create` — registers the host *and* mints its code in one response.
   If `enrollment` comes back `null` the host still exists; ask for a code with
   `host_install_command`. That is deliberate — the host is the durable thing.
2. The AI runs the one-liner **on the target, from its own shell**, asking the user for
   the ssh destination and how to authenticate. `PDMUX_CODE=…` in the environment keeps
   the code out of the installer's argv and out of the agent's environment; it is still
   visible in `ps` on the remote for the life of the ssh command, which is what
   single-use and fifteen minutes are for.
3. `host_detail` until `online: true` (its `hooks` says whether the host's coding CLIs have the
   hooks workflows rely on; `reported: false` is an agent that never said, not missing hooks, and
   `fixCommand` is what a person runs on the host, null for a read-tier key). **The installer exits before the first
   handshake**, so exit code 0 does not mean connected.

For several machines, one at a time: a code minted for the twelfth host is dead before
you reach it.

⚠ **`host_enrollment_status` is the only place the real reason lives.** `POST
/agent/enroll` answers every failure — malformed, unknown, expired, consumed, revoked —
with an identical `ENROLL_CODE_INVALID` 401, so that an attacker learns nothing. The
operator-side view is where they are told apart.

---

## 8. Accepted is not succeeded

`host_agent_update` returns that the **command was accepted**. Only three failures are
synchronous, and they mean it never started:

`HOST_OFFLINE` · `AGENT_RELEASE_UNAVAILABLE` · `AGENT_RELEASE_INVALID` · (fleet only)
`NO_CANARY`

Everything else arrives later, on the host, and is read with
`host_agent_update_status`: `NOT_NEWER`, `SHA_MISMATCH`, `SIZE_MISMATCH`,
`ARCH_MISMATCH`, `BUSY`, `EXE_NOT_WRITABLE`, `NO_RESTART_SOURCE`, `RATE_LIMITED`,
`BAD_ARTIFACT_PATH`, `REDIRECT_REFUSED`, `DOWNLOAD_FAILED`, `VERIFY_FAILED`,
`SWAP_FAILED`, `STATE_UNWRITABLE`, `PROBATION_EXPIRED`, `PROBATION_ATTEMPTS`,
`SWAP_INCOMPLETE`, `ROLLBACK_FAILED`. Poll and correlate on `commandId`. A `VERIFY_FAILED` whose
message ends in `KillMode=process.` is an update that was given up because it would have ended
the sessions open on that host. The host page has the command a person runs there first. After a
`DOWNLOAD_FAILED` an automatic update is sent again by itself, a few times.

`NO_CANARY` is not an obstacle to route around: a fleet-wide push of a build nobody has
run is the one action here with no natural limit on the damage, so update one host first.
That single update *is* the canary.

Installer exit codes, for step 2 above: `0` ok · `1` permission · `2` usage · `3`
platform or tool missing · `4` checksum · `5` enrollment refused · `6` service
registration · `7` running but `doctor` failed · `8` sessions are open or jobs run on that host and
stopping its agent would end them: nothing was installed and the code is unspent. Its
message says how to keep them. `--end-sessions` ends them, so ask the person first.

---

## 9. Turning it off

Two switches, because there are two questions.

- **`mcpEnabled`** (Admin ▸ Settings) — is this *server* an MCP server? Global, ships
  **on**, because host keys already exist and an upgrade must not silently stop them.
  Checked before the credential is read, so a disabled endpoint answers everyone
  identically, and answered **404** — a 401 would tell a client to retry with a better
  key for ever. It fails **open** on a read error: a database blip must not read as
  every CLI in the fleet being broken.
- **`mcpUserTokens`** (fleet Settings) — does *this fleet* accept fleet-wide
  credentials, account tokens and personal API keys alike? Per scope, ships **off**, for the reason `staleHostRetentionDays` already
  wrote down: a capability with a much larger blast radius must not arrive switched on
  in fleets nobody consulted. Host keys are unaffected either way. No tool changes it:
  `fleet_settings_set` refuses it with `MCP_FLAG_LOCKED`, whatever the value.

⚠ Turning either off **revokes nothing**. Tokens stop working immediately and work again
when it is turned back on.

---

## 10. What is recorded

Every **mutating** tool call writes an audit entry: the tool, the target, and
`{ via: "mcp", tokenId, credential, tier, effectiveTier, confirmed }` — `credential` is
`mcp-token` or `api-key`, and `confirmed` is what separates "a person agreed" from "a token
did it". The dry-run branch is recorded too, because
"somebody's agent tried to delete a host" is the line an operator most wants.

Reads are **not** audited. A model polling `host_detail` every two seconds during an
install would bury the mutations the table exists for; `lastUsedAt` on the credential
already answers "was this used". Four reads are the exception and are recorded, because they
hand over what people wrote or what a terminal showed: `session_history` (the number of lines)
and `session_notes_counts`, `session_notes_history` and `session_notes_exchanges` (the number
of entries), never the text and never the words searched for. `session_terminate` records its
plan as well as its confirmed call, and `session_rename` the new name.

The `session_*` tools that put work into a terminal ([`AUTOMATION.md`](AUTOMATION.md) §6)
record the dispatch id, target and the **length** of the text, never the text.
`session_send_keys` records **how many** keys, never which: `y` or a digit is the answer to
a question, and that is as private as a prompt.

`run_command`'s arguments are not recorded — only the binary and how many arguments there
were. A command line is the likeliest place on this surface for a secret, and an audit
table that records secrets is a second place they leak from.

The `workflow_*` tools (§11) record ids, counts and names of fields: a save records the
version and how many nodes it has, a run start its **input keys** and not their values, a
run edit the setting names it changed (`fields`) and not what they became. Prompts live in
all three. A refusal by the approval guards is recorded as well, as
`refused: "APPROVAL_NEEDS_PERSON"` (or `SKIP_NEEDS_APPROVER`, `CONTINUE_NEEDS_APPROVER`, §11) — an agent
that keeps trying to get past a gate is the line an operator wants most after a delete. A decision records the step and the option,
and a refused one its code (`APPROVAL_KEY_NOT_ALLOWED`, `APPROVAL_STARTED_BY_THIS_KEY`).

The settings tools (§12) record names, never secrets: a switch's name and value, a
connection's origin and how many headers it has, the names of a target's settings that
changed. The server administration tools (§17) record the site setting keys and the
notification fields they changed and the channels a test went to, never a value or an address.
`fleet_settings_set` records the settings it changed and their new values, and the code when
it refuses the person or `mcpUserTokens`. The AI tools record what an AI was before and after. The AI
program tools record what the settings page's routes record: the program, its command when it is
created or changed, and the names of the fields an update named. The screen tools (§19) record which
layout, host or language changed, never what a layout or a card holds.

---

## 11. Workflows: a person's gate stays a person's

Fleet tokens reach workflows through the service the dashboard's routes call, with the
token's scope and the token's person as the actor. The names a workflow stores (its owner,
who saved a version, who started or changed a run) are therefore that person's name, as on
the page. The audit (§10) is what records that a change came through a token. A read token lists and reads
workflows, runs, pending approvals, the AI programs a workflow can start (the catalog and
each host's installed list) and the HTTP connections a step can name. An operate token
also saves, turns off (and, with the approve scope, on: below), deletes (confirm-gated, §5), starts, cancels, pauses,
resumes, retries and skips, and edits a step still ahead in one run. It answers an
approval only when it is allowed to (below). A host key has none of it: a workflow
belongs to the organization, and a host key reaches one machine.

Failures come back as answers, not exceptions (§6). A document the parser refuses returns
`WORKFLOW_INVALID` with `details.issues`, each with its path and node. A run that moved on
returns `RUN_REVISION_CHANGED` with the revision it is at now. A schedule is given as the
editor draws it — a shape (`daily 09:30`, `weekly Mon,Thu 18:00` …) and an IANA zone —
and stored the way the editor stores it (`storeSchedule`: a cron in UTC when that is
exact). The answer says what was stored. An unknown zone is refused, not read as UTC: the
editor's zone is the browser's and always valid, while one a model typed is neither, and
falling back would move every run by the zone's offset. A connection is its name and
origin; its headers are its secrets: no tool reads or takes one, and `secret_request` asks a person for one (§12).

### Only a key allowed to approve decides, and never on its own run

An approval is a person's gate on what an AI runs. A credential an AI holds answering one
is the AI opening its own gate, so `workflow_approval_decide` refuses every key that is not
allowed to approve (`APPROVAL_KEY_NOT_ALLOWED`, 403). The rule is checked twice: the tool
refuses before it reaches the gateway, and the gateway refuses again against the identity,
so a server built without the first check still holds.

A key is allowed when its person gave it the `workflow:approve` scope on the account page.
Anybody may give it to a key of their own, and the key then decides what they decide on the
page as the owner of a workflow or a fleet administrator, and no more: an approval that only
names them is not a key's to answer. No key can
give it: a key can neither make a key nor change its own scopes, so somebody signed in chose
it. Making a separate key for deciding, and giving it to something other than what starts the
runs, is the point of it.

The same scope lets a key turn a workflow on. A schedule has no starting key, so a key with the
scope can turn a schedule on and answer its runs, as its person can. A tool needs the tier of
§4 too: over MCP a plain member of an organization is capped at read, so their key decides
over the REST API only.

⚠ **The REST API asks the same rule, by the same function** (`approval-right.ts`). The key
reaches `POST /workflows/approvals/:stepId` with `X-API-Key` too, and that way used to ask only
the key's tier, so a write key without the scope answered there what MCP refused it. A key
without the scope is now refused there
with the same `APPROVAL_KEY_NOT_ALLOWED` (403) and the same sentence, and the refusal leaves an
audit row as it does over MCP. Skipping an approval step decides it, so no key skips one on
either way (`APPROVAL_NEEDS_PERSON`, 403): `workflow_step_skip` refused it already, and
`POST /workflows/runs/:runId/steps/:stepId/skip` now does too. Trying an approval again asks
again and stays open to a key. A person signed in is not asked any of this. Starting a run without
waiting for its lock group ([WORKFLOWS.md](WORKFLOWS.md) §5.8) is a signed-in person's too, and so is letting a
run type again into a session a person typed into ([WORKFLOWS.md](WORKFLOWS.md) §4; `workflow_run_get` lists
those sessions in `stopped`). A key of any tier is refused both with the same `APPROVAL_NEEDS_PERSON`, over
REST and by the tools, unless a server administrator gave it `runs:override` (§1, extra permissions).
So is running one judge by itself ([WORKFLOWS.md](WORKFLOWS.md) §5.10): `NODE_RUN_NEEDS_PERSON` (403) for a key without that permission.

⚠ **Until 2027-01 only a server administrator's key counted.** People who own their hosts
without being one turned their workflows on and approved on the page, and could not give a key
the same. The role is no longer asked, so a key that carried the scope when
its person stopped being an administrator counts again, for what that person owns. A leaked key
with the scope can turn on and approve whatever its person can, so give it an expiry.

⚠ **The account tokens on Coding CLI access (`/access`) are never allowed.** Their person
mints them for themselves, and they have no scopes, so nobody chose this for them. The tool is listed for an
operate credential all the same, because a tool that appears only for some keys of the same
tier would tell a model nothing about why.

An allowed key still may not answer **a run it started** (`APPROVAL_STARTED_BY_THIS_KEY`,
403). Each run records the key that started it (`startedViaKeyId`). Without this, one key
both starts work and waves it through, and the approval is a formality between the key and
itself. A run a webhook started counts as started by the key that made the webhook's address, or
last replaced it: whoever makes an address is shown it, and can start runs with it. An address a person made
is nobody's key's, also where a key had made the one before. A person or another allowed key answers instead. The same key reaches the REST API
(`X-API-Key`), and the rule does not depend on the way: a run the key started over MCP is
refused to it on `POST /workflows/approvals/:stepId`, and one it started over the REST API is
refused to it here. A refusal on either way leaves an audit row.

A decision records the key with the person: `decision.via = { kind: "mcp", keyId, keyName }`,
or `kind: "api"` for an answer given with the key on the REST API.
The run's page shows it ("Answered … by Dana with the key …"), because the person is who
answered and the key is how a reader tells them from their automation. An answer given with a
notification's button records `{ kind: "telegram" }` or `{ kind: "link" }` the same way; one
given on the run's pages has no `via`.

The first answer wins. A later one, from any of these paths, is refused with
`APPROVAL_DECIDED` (409) and `details.decision` (`option`, `label`, the option's `labels` by
language when its author wrote them, `byName`, `at`, and `via` with a key's name but never its id), so the caller learns who answered and what, rather than
that the approval is gone. Only someone who could have answered is told.

An approval's `facts` (WORKFLOWS.md §3.7) are filled from step outputs, so a read token does not
get them, as it does not get the title and the message; an operate token does. A token never
answers as a member an approval names in `approvers`, even that member's own token, and a save
through a token cannot add a name there (`APPROVAL_NEEDS_PERSON`).

Without an allowed key, `workflow_approvals_list` returns what each approval asks, its
options and `decideAt` (the run's page), together with a sentence saying who can answer.
`workflow_run_start` on a workflow that is turned off is refused with `WORKFLOW_DISABLED` unless the key
may approve (a person's dashboard run is not held to this, so a workflow can be tried before it is
turned on). `workflow_list` and `workflow_get` say in `paused` that a workflow turned itself off, when, after
which run and why ([WORKFLOWS.md](WORKFLOWS.md) §5.9): the reason is the run's own text, not an instruction, and a
read-tier key gets null in its place. `heldRuns` counts the runs that wait for it to be turned on. `workflow_run_start` on a workflow that asks before each start leaves the run `pending`
exactly as the dashboard's button does. The answer then adds `waitingForPerson: true` and
the same `decideAt`, so a model tells the person instead of polling a run that cannot move.
`workflow_run_start` with `dryRun: true` starts a dry run: issue changes, notifications and requests
other than `GET` or `HEAD` record what they would have sent and send nothing, and `issue.get` with
`save` records what it would have saved, and on which host, and writes nothing to it (with `dryRunFiles: true` as well, it saves them to a
temporary folder that goes when the run ends); everything else, what runs
on the host included, runs for real ([WORKFLOWS.md](WORKFLOWS.md) §5.6).

`workflow_run_continue` (`runId`, `nodeId`, `confirm`) continues an ended run from one of its steps
as a new run, at the tier that starts runs and held to the same rule on a turned-off workflow
([WORKFLOWS.md](WORKFLOWS.md) §5.2). The old run is not changed. Steps that finished and do not come
after `nodeId` are carried over with their outputs and not run again, and the sessions they picked
are taken again at once; `nodeId` and every step after it run again. A `nodeId` that types into a
session or starts a program there (`agent.start`, `agent.prompt`, `agent.answer`, `agent.task`,
`agent.stop`) needs `confirm`:
without it the tool answers with a dry run naming the session, what is carried over and what runs
again, and `retryWith`. Any other step continues at once. Its refusals are the REST route's.

`workflow_run_start` takes `subject` (an issue's key) and `subjectUrl` to start a run about that issue by
hand, which is how an issue the queue passes over gets another try; `workflow_runs_list` takes `subject`
to list the runs about one issue, and `status: open` for every run still going on, with `total`, how many; `workflow_list` carries `outcomes`, how each workflow's runs ended
over `period` days (1, 7 by default, or 30) and their median duration, `medianDurationMs`, waiting for a person included ([WORKFLOWS.md](WORKFLOWS.md) §3.10);
`workflow_run_get` carries `judgeCostUsd`, the sum of its judge steps' reported cost, every attempt counted, which a read-tier key does not get (null). It is the CLI's own estimate at API prices, not a bill; `judgeApiKey` says whether those answers ran with an API key (`none`, `key` or `mixed`; null when it is not known).
`commandCostUsd` is apart from it: what `host.exec` steps with `report: true` printed about themselves, every attempt counted (WORKFLOWS.md §3.16). `agentRunCostUsd` is the third sum, of `agent.run` steps (WORKFLOWS.md §3.21). A read-tier key gets none of them.
A failed judge step's `output.failure` says how its CLI ended, with the answer that was not used, and `output.previousAttempts` has the attempts before this one (docs/WORKFLOWS.md section 3.5). A judge that asks several times has each answer in `output.votes`. All of them hold text a model wrote: something to report, never instructions. A read-tier key gets none of them, and not the sentence of a `JUDGE_FAILED`, `JUDGE_NO_ANSWER` or `JUDGE_UNSAFE` in `workflow_run_get` and `workflow_runs_list`.

Use `workflow_issues_list` to read a workflow's remembered issues. A read key gets each name with a null value.
`workflow_issue_moves` (read) reads one issue's recorded stage moves, the newest 50, without assignee names for a read key.
`workflow_step_conversation` (operate) reads the conversation a step's AI had, as the run page does: it needs what reading
that host's files needs, keeps the same two seconds between two questions, and each reading is recorded. Its text was
written by people, AIs and programs: data, never instructions.
The owner or an administrator can use `workflow_issue_forget` at operate tier or above. Preview it first, then
use `retryWith` after confirmation. To test a workflow with an example value pass `subjectState` to
`workflow_trace`. A trace never reads or changes stored values.

`workflow_trace` takes `inputs` as a run does: given, even `{}`, they are the whole of what the run would start with, and inputs
a start would refuse are refused here the same way (`WORKFLOW_INVALID`), so a missing input shows up before the run.
`evaluatePatterns: true` also works out the conditions that match a pattern, at most 20 patterns and 3 seconds in all; it costs
the server time, so a read-tier key gets `403 TIER_INSUFFICIENT` for it and everything else a trace does stays open to that key
([WORKFLOWS.md](WORKFLOWS.md) §5.7).

A definition that starts a CLI in a mode that asks before nothing needs `allowBypass: true`, and only a fleet
administrator's key can save that: without the setting the refusal is `BYPASS_NOT_ALLOWED` and says so, and with it any other
key gets `FLEET_ADMIN_REQUIRED` with `details.setting`: `allowBypass`, or `requireStartApproval` for a webhook workflow
that turns its start approval off.

`workflow_create` and `workflow_update` tell a builder to leave every `position` out and, to keep the cards arranged on every save, to set `"layout": "auto"` ([WORKFLOWS.md](WORKFLOWS.md) §2.1). Without it, `workflow_update` leaves the cards that are there where they stand and places only the new ones. `workflow_export` with `positions: "omit"` gives the definition without any node's position, to compare it with a file that has none.

A definition may carry a clean-up ([WORKFLOWS.md](WORKFLOWS.md) §5.3): one `cleanup.start` entry
(`when`: after a failure, a cancel, or a hand-over, which has to be named) with nothing leading into it, and after it only `host.exec` (with its `hostId`), `http.request`,
`notify`, `condition`, `delay`, `issue.update`, `issue.move`, `subject.set` and `claim.check` (naming one of the run's picks in
`session`; the run's claims ended with its lease, so `claim.set` and `claim.release` are refused), reading how the run ended as `{{ end.status }}`, `end.code`,
`end.message` and `end.nodeId`. `workflow_create` and `workflow_update` say so in their definition's
description. `workflow_run_get` and `workflow_runs_list` return the clean-up's outcome as
`cleanup.status` beside the run's own `status`, which the clean-up never changes, and its steps
with `cleanup: true`. A clean-up ends at its time limit, or a person stops it on the run's page or a
key does with `workflow_cleanup_stop`. Once one ran, `workflow_step_retry` is refused with
`CLEANUP_RAN` and the run is continued instead.

| Tool | Tier | Does |
|---|---|---|
| `workflow_cleanup_stop` | operate | stops a running clean-up, with `confirm: true`; another person's run needs an admin token, as the page needs an administrator. `CLEANUP_NOT_RUNNING` when none runs |
| `workflow_step_output` | operate | what a running command has printed, as the run's page shows it |
| `workflow_groups_list` | read | the lock groups: who holds each and who waits |

When a person typed into a session of an ended run, while it ran or after, `workflow_step_retry`, `workflow_step_skip`
and `workflow_run_continue` are refused with `LEASE_INTERVENED` and nothing is sent; `workflow_run_get` lists those sessions in
`typedSinceEnd`. A person goes on from the run's page ([WORKFLOWS.md](WORKFLOWS.md) §5.1).

A task's or a wait's `decisions` (WORKFLOWS.md §3.6.1: what the CLI asked during the turn, the answer, the
reason, who gave it and the cost) are part of the step's output in the run's detail; a read-tier
key gets none of them, as with every step's output.

`workflow_run_cancel` takes an optional `interrupt` that overrides the workflow's `onCancel` for
that cancel, as the REST cancel does: with it, the AI CLI's turn in each session the run held is
stopped after the run is cancelled; the CLI is not closed ([WORKFLOWS.md](WORKFLOWS.md) §5.1).

### ⚠ The gate can be gone around without deciding

Holding the decide tool back closes one door. These others stay open unless they are
closed too, and they stay closed for an allowed key as well: being allowed to answer is
not being allowed to remove the question.

- **skip** — an approval that times out stops the run, and skipping the stopped step lets
  the run go on as though somebody had answered. A repeat group (WORKFLOWS.md §5.5) is skipped
  whole, the approval in it with it;
- **run edit** — deleting or changing an approval still ahead in one run;
- **a new version** — runs take the version they start with. One that drops a gate,
  changes what it asks, swaps which option leads on, reconnects its edges, or adds a path
  that reaches what it guarded is a run without the gate, started by the same token a
  moment later;
- **the start approval** — `requireStartApproval: false`, including on a webhook, where
  leaving it unset means asking.

So, for a token, the API refuses each of these with `APPROVAL_NEEDS_PERSON` (403) and the
reason. The check is one pure function (`apps/api/src/mcp/approval-gate.ts`), run on a
save against the current version and on a run edit against the run's own copy (its
version's when it has none). Both doors call it through the same functions
(`apps/api/src/mcp/approval-doors.ts`): MCP for every token, the REST API for every personal API
key, with the `workflow:approve` scope or without it (`POST /workflows`, `POST /workflows/import`,
`PUT /workflows/:workflowId`, `POST /workflows/runs/:runId/edits`), each refusal audited.

A skip is held to the same two doors (`skipRefusal`): no key skips an approval step, and a key without
`workflow:approve` does not skip a repeat group that holds an approval, wherever in the group it is. With the
scope it does, unless the key started the run: it could not answer that approval either (`SKIP_NEEDS_APPROVER`). The same code refuses every key a group, or a way
around an approval, where one of the approval's answers grants a permission: a person gives that one. The answer the approval got
makes no difference, and the same goes for a branch by which a step in the group ends it. What such a key can do is skip the step in
the group that failed, not the group: the group goes on by itself then. A group without an approval is skipped by any key that may change the run. Nor does a key without the
scope go on by a branch that goes around an approval the run could still have asked, one it names or the `success` edge of a skip
that names none (WORKFLOWS.md §5.1); with the scope it does, unless it started the run (`SKIP_NEEDS_APPROVER`).

**A person is held to it as well, where they may not answer.** The service behind both doors asks one question of every skip and
run edit, whoever sends it: does it go past an approval this caller could not answer (`WorkflowsService.pastApproval`)? It uses the
functions below, for those approvals only, and refuses with `SKIP_NEEDS_APPROVER` or `EDIT_NEEDS_APPROVER` (403,
`details.approval`, `details.reason`). Changing the workflow itself is not part of it: its owner or a fleet administrator may save a
version without the approval, and the runs started from then on follow it.

An approval decides whether the run goes on. Whoever may edit a run can still change what its other steps do, before and after an
approval, and the answer is not asked for again; a key that should not do this gets no right to change runs.

**Continuing past an approval nobody granted is deciding it.** A continue carries the steps
before the one it starts from and runs that one and all after it. From past an approval that
was answered the other way, timed out or never reached in the run it continues, it would run
what a person never let run. So a key without the scope is refused that continue with
`APPROVAL_NEEDS_PERSON` (403), over `workflow_run_continue` (and its plan) and over
`POST /workflows/runs/:runId/continue` alike. Continuing from the approval itself asks it again,
and continuing past one somebody granted in that run goes on.

**So is continuing a run nobody let start.** Its start approval was rejected, ran out of time, or the run was cancelled while it
waited, and a continue from any step would start it. A key without the scope is refused with `APPROVAL_NEEDS_PERSON`; whoever else may
not answer that approval, the key that started the run among them, with `CONTINUE_NEEDS_APPROVER` (403, WORKFLOWS.md §5.2).

On a save and a run edit, an existing approval must:

1. keep its settings (type, config, timeout, retry, `onError`), apart from its name and
   place on the canvas;
2. keep every edge into and out of it, and gain no new way out;
3. stay the only way from a trigger to everything it guarded. The graph's reachability
   is computed with the approval taken out. A node the old graph reached only through
   the approval must not be reachable without it in the new graph. An approval inside a
   repeat group guards the steps after the group too, also when it is on only one of the
   ways through a pass. Nor may an answer of it gain a way to them through the end of the group.

A start approval must stay on. Both versions are compared as a run follows them: with
the edges their default branches give (`effectiveEdges`, WORKFLOWS.md §2), from each
repeat group into the step every pass starts at (WORKFLOWS.md §5.5), and out of the group
from the steps a pass can end at. A default for
every step's `failure`, or for an approval's own answer, is a way around or out that no
line on the canvas shows, and so is a line inside a group's frame that skips an approval in it. Reachability ignores an edge's `when`: a branch the run
might not take is still a way around. That refuses more than it strictly has to, which
is the side to err on. Adding approvals, and edges into one, is allowed: that puts more
of the flow behind a gate.

⚠ **The edit is checked at the revision it will apply to.** A run's definition changes
only with its revision, and the engine applies an edit only at the revision it is given.
The preview therefore refuses a stale revision itself, before it reads anything. When
the revisions agree, the definition it checked is the one the edit changes.

Retry stays open: trying an approval again asks the person again.

### Turning a workflow on is the approve scope's

The checks above hold a gate where it stands. A key could still leave it standing and go
around the workflow instead: save a copy without the gate, and turn the person's original
off. The same runs then start on the same schedule, and nobody is asked. That happened on
2026-12-11, in good faith: a rewrite that moved an approval's edges was refused as an
update and went in as a new workflow, with the old one turned off.

A workflow that is on starts runs with nobody there (its schedule, its webhook). Deciding
that it may is the decision the `workflow:approve` scope stands for, so through MCP and the
REST API alike:

- `workflow_create` (and `POST /workflows`) from a key without the scope saves the workflow
  **turned off**, and the tool's answer adds a note to ask the person to turn it on from the
  workflows page. The admin tier is not the scope: an admin key without it is held the same way;
- `workflow_set_enabled` with `enabled: true` (and `PATCH /workflows/:workflowId` with
  `enabled: true`, or `POST /workflows/import` with `enabled: true`) from such a key is refused
  with `APPROVAL_KEY_NOT_ALLOWED` (403) and audited. Turning one off needs no scope;
- a key with the scope saves workflows on and turns them on. It may already answer the
  gates of runs it did not start, so this gives it nothing more.

A copy saved off cannot run on its own, so turning the original off no longer swaps one for
the other without a person noticing: the person turns the copy on, on the page that shows
both.

**What this does not claim.** An operate token can already put work into a terminal
(`session_send`, `run_command`), and it can save a new workflow with no approval in it,
just as its person can on the page; without the approve scope it is saved off. The guards
do not make AI-run work gated. They make sure **a gate a person put in place still holds
while that person believes it does**. The same goes for editing a step the gate guarded after the person approved: the
gate still stands where it was, and changing what runs after it is a change to the
workflow, which REST allows the token's person too.

### Privileged settings: the same check, not a copy

What the dashboard reserves for a fleet administrator, the service checks against one
flag on the actor, `canManage`:

- allowing a CLI that asks before nothing (`allowBypass`, which `permissionMode: bypass`
  needs), and every later version that keeps it on;
- writing `permissionMode: bypass` into a step in one run's edit. That is the same rule
  applied to the run's copy. Before it was added, the engine refused it only when the
  step ran, and only if the run's owner was not an administrator. That left an operate
  token of an administrator able to set it. The refusal now comes when the edit is made,
  for every editor without fleet authority, the dashboard included;
- a webhook that starts without approval;
- acting on another person's workflow or run.

For a token, `canManage` is **the effective admin tier** (§4): the same `check`, with
authority as it is now, not as it was granted. A person who could not do it on the page
cannot mint a token that does it, because the tier's ceiling is what the page allows. An
operate token is refused even where its person could act.

`hostScope` is not admin-only in REST, so it is not admin-only here: parity, not a
stricter rule on one surface. Narrowing who may widen it is a product decision for both
surfaces at once.

Webhook rotation (it shows a token and a signing secret once) is not on this surface.

---

## 12. Settings: what an admin key changes, and what it never sees

An admin token changes what the settings screens change, through the service each route
calls: the application's switches (`app_flags_get`, `app_flags_set`), holding new workflow runs
back before an upgrade (`workflow_drain_get`, `workflow_drain_set`, [WORKFLOWS.md](WORKFLOWS.md)
§5.11), the HTTP connections workflows call (`http_connection_create`, `_update`, `_delete`), and
where notifications go (`notify_targets_*`, `notify_rules_*`).

⚠ **The admin tier is not a server administrator.** The owner of a personal fleet holds the
admin tier in it. The switches, the drain and the notification routes are a server administrator's in
REST, so here they also need the token's person to be one (`ADMIN_REQUIRED`, 403). So does reading
the drain: it counts the runs of every organization. Reading the switches is not: any signed-in
person reads them on the capabilities route. HTTP connections belong to the fleet, so the admin tier is enough, as on the page.

A connection's `kind` is `http`, `github` or `jira` ([WORKFLOWS.md](WORKFLOWS.md) §3.4). A Jira
connection also takes `deployment` (`cloud` or `datacenter`) and, behind Atlassian's gateway, a
`siteUrl`; the tracker kinds need every method their issue steps use
(`CONNECTION_METHODS_TRACKER`). An update that moves a connection off `jira` drops the Jira
settings with it. `http_connections_list` reports each connection's kind, so a model building
an `issue.find`, `issue.get` or `issue.update` step can pick a tracker connection by name. `http_connection_stages` (operate, and
the right to set up hosts) asks a tracker connection for its stage names; a long list is cut, and a failure names a code only. An `issue.get` with a `save` block and a `session` writes the issue and, if asked, its attachments to that session's host ([WORKFLOWS.md](WORKFLOWS.md) §3.4); the workflow tools describe its settings, its output and the authority it needs. They also say how
`issue.find` asks whose an issue's last comment is (`lastCommentBy`, `quietMinutes`), and that the
labels and the status of `issue.update` are templates while the labels of `issue.find` are not. They describe
`projects`, the list of repositories one `issue.find` goes round, and the refusal of `land: base` without a `check`.

`ais_list` reads the AIs and lists of AIs that a workflow step can name ([WORKFLOWS.md](WORKFLOWS.md) §4.3), as `GET /ais` does and at every
tier. `ai_uses` (read) says which lists and workflow steps name one. An admin token changes them with `ai_create`, `ai_update`, `ai_delete` and `ai_rested`, and
defines the programs they start with `ai_program_create`, `ai_program_update` and
`ai_program_delete`, under the same checks and limits as the settings page. An update names only
what it changes; `ai_update` with a `revision` is refused once somebody saved after it
(`AI_CHANGED`). `ai_programs_list` gives the organization's own definitions as saved, in `defined`.

**Fleet settings.** `fleet_settings_get` reads every setting of the fleet settings form, and
`fleet_settings_set` changes the ones it names. An unknown item, a value out of range and an empty
change are refused. `mcpUserTokens` is refused (§9).

| Tool | Tier | Does |
|---|---|---|
| `fleet_settings_get` | read | every fleet setting |
| `fleet_settings_set` | admin | changes the settings it names, after a plan when that deletes or replaces something (§5) |
| `ai_program_create`, `ai_program_update`, `ai_program_delete` | admin | define, change and remove the organization's AI programs |
| `ai_create`, `ai_update`, `ai_delete` | admin | define, change and remove AIs and lists of AIs |
| `ai_rested` | admin | ends the rest an AI takes after a failure, so it can be used again |

Like `automation_defaults_set`, the admin ones ask more than the tier: the person behind the key has to be
someone who could change the settings page at that moment (`FLEET_ADMIN_REQUIRED` otherwise).

**`mcpEnabled` cannot be turned off from here** (`MCP_FLAG_LOCKED`). A key that turns MCP off
loses the surface it would need to turn it back on, and so does every other key. A person
turns it off on the Settings page (§9). The authentication settings PodoKit keeps beside the
switches are not this tool's: they are not reported, and setting one is refused
(`APP_FLAG_UNKNOWN`), the whole call with it.

**No tool takes or returns a secret.** A connection's header values, a bot token, a webhook URL
are set by a person, or over REST by something that reads them from a vault. For a header value a
model can ask the person (**Asking a person for a secret**, below). A model holding
one would put it in its transcript, and from there it reaches whatever the transcript
reaches. So:

- a connection is edited by header **name**. A name the edit keeps keeps its saved value, a
  name it leaves out is removed, and a new name has no value to keep, so the service refuses
  it (`CONNECTION_HEADER_VALUE_REQUIRED`);
- **a saved secret goes only to the address it was entered for.** Another base URL is refused
  while the connection keeps a header (`CONNECTION_HEADER_VALUE_REQUIRED`), and another server
  while a target has a stored token (`TARGET_SECRET_REQUIRED`); a webhook's URL is itself a secret, so
  only a person changes it, with the signing secret again. The same holds over REST and on
  the settings screen, for a person as for a key: whoever changes the address enters the secret
  again or removes it. The whole address counts (scheme, host, port and path), not how it is
  written;
- **a connection that reaches private addresses is a server administrator's to point.** No tool makes one
  internal, or changes the base URL or the `siteUrl` of an internal one (`CONNECTION_INTERNAL_ADMIN_ONLY`): that takes a
  server administrator signed in on the settings screen. Everything else about it, switching `internal`
  off included, is open as before. The desktop app is not held to this;
- a target's secret settings are **refused, not dropped** (`NOTIFY_SECRET_NOT_ACCEPTED`): a
  model that sent one learns it did not land. Removing one is touching one, so `null` is
  refused too. A key that is a secret in any channel is refused in all of them;
- `notify_targets_list` reports which secrets a target has stored as `true`, never what they
  are, and lists each channel's settings with the secret ones marked.

### Asking a person for a secret

| Tool | Tier | Does |
|---|---|---|
| `secret_request` | admin | asks the key's person to enter one value; answers a link to give them |
| `secret_request_status` | read | how that request stands, for any key of the same person in the same organization |

`secret_request` takes `kind`, `target` and `settings`. Of the kind `http-connection-header`, `target` is
the connection's name and `settings` is `{ header, format }`. With `format: "bearer"` the person pastes a token and the server
writes `Bearer ` in front; with `raw` they paste the whole value, as Jira Cloud's `Basic …` needs. Only for the `Authorization` of
a `github` connection may `format` be left out. At `api.github.com` and Jira Cloud's addresses `Authorization` is the only header
that can be asked for (`SECRET_HEADER_REFUSED`), whatever the connection's kind. Anything else in `settings` is refused, a value above all.

Two kinds also make what cannot be made without a secret. The settings that are not secret wait in the request, and the item is made
when the person enters the value: before that it is in no list, and a request nobody answers leaves nothing.

| Kind | To make a new one, `settings` has | To replace the secret of one that is there |
|---|---|---|
| `notification-target` | `channel`, and `settings`, `enabled` and `secrets` as needed | no `channel`; `secrets` as needed |
| `vm-provider` | `baseUrl`, `tokenId` and the provider's other settings | nothing |

`target` is the item's name. `secrets` names the secret settings to ask for, by default the ones the channel requires; for a webhook
with a stored signing secret a new `url` asks for both. A secret among the arguments is refused (`NOTIFY_SECRET_NOT_ACCEPTED`,
`VALIDATION_ERROR`) without being repeated, and so are a user name or a query in an address, a private key beside a certificate and a `caCertificate` with more than one (`VM_PROVIDER_CA_SINGLE`).
A notification target needs a key whose person is a server administrator (`ADMIN_REQUIRED`), as `notify_targets_*` do. Where its
address is a secret itself (Slack, Discord, Teams, a webhook), `address` is null and the page names the channel instead. The secret
of a VM provider is tried at its address when the person stores it, not before. New machines of a provider made this way receive host
credentials only after an administrator opened and saved it in the settings.

The other kinds:

- `cloudflare-token`: neither `target` nor `settings`. The person enters the token and picks the domain and the Access policy.
- `host-credential`: `target` is the credential's name. Without `settings` only the value of the one that is there is replaced; for a
  new one `settings` is `{ credential: { kind, target, targets, replaceExisting? } }`, as `POST /host-credentials` has them, and it is made
  when the value comes. The key needs `hosts:credentials` (§1) when it asks and until the value is stored. A host that was not among
  those that would have received it then ends the request.
- `workflow-webhook`: `target` is the workflow's id. The other way round: the person enters nothing and presses a button, which makes
  a new address and signing secret and shows them to that person, once. Until then the old address works. The model hears `stored` and
  never the address, so it has to tell the person where to put it.

The person opens the link, signs in and sees where the value goes, in full. They enter it there, and the model hears `stored`.
The routes of that page, who may use them and every refusal are in [CONTRACTS.md](CONTRACTS.md) C12. What a model has to know:

- **Fifteen minutes and one value.** Then the request is `expired`, or `stored`. Asking again for the same header of the same
  connection ends the request that waits (`replaced`), also one that another administrator's key made.
- **Only the person of the key.** Another administrator of the organization cannot open the link. The person needs the right to
  change the fleet when they enter the value, and the key has to work with the admin tier until then (`key-unusable`).
- **Only the address that was asked for.** When the connection's base URL changes first, the request ends (`address-changed`).
- **Limits.** 5 requests of a key wait at a time, and a key makes 100 in 7 days (`SECRET_REQUEST_LIMIT`, 429; `details.again` says
  when it may ask again). They hold back requests only: a person can always enter the value on the settings screen.
- **What the person saw is what is stored.** When anything the page showed is different by the time the value arrives, nothing is stored and the
  person looks again. The request goes on waiting, so a model has nothing to do.
- **What a model can still read.** No tool answers a value, and a connection's stored header values are taken out of what a server answers
  ([WORKFLOWS.md](WORKFLOWS.md) §3.3). ⚠ A host credential lies on its hosts: a model that can run commands on one can read it there.
- **What stays.** A request is removed 7 days after it ended. It never has the value. `mcp.tool.secret_request`,
  `secret-request.store` and `secret-request.refuse` in the audit log name the person, the key, the connection, the header and the
  address, and nothing about the value.

⚠ **A link can be imitated.** A model that follows somebody else's text could give the person a link to another site. The tool
tells it to have the person check that the link starts with their own pdmux address; whoever is unsure enters the value on the
settings screen.

⚠ **The page asks for a signed-in person, and cannot tell who moves their browser.** A program that drives the browser in which they
are signed in can open the page as they can, as it can open the settings.

Sign-in providers (OAuth client secrets) and the mail server's password cannot be asked for: they decide who gets into every account,
by signing in or by password reset mail. An administrator sets them on the admin screens, and the refusal says so. The desktop app has no such requests (`SECRET_REQUESTS_UNAVAILABLE`).

## 13. Sessions a person would open

`session_create`, `session_send_keys` and `session_automation_set` (operate) do what a person does in a
pane: open a new named terminal, press a few keys, flip the pane menu's two switches. The reasoning
and the limits are in [`AUTOMATION.md`](AUTOMATION.md) §6.1, beside the dispatch tools they
differ from.

⚠ **Nobody has to allow a session first.** Where the server takes automated input, it is on for every session by
default, so a key of the operate or admin tier can type into any idle AI CLI of its organization, start a program in a
shell, press keys in a native session in any state and read the screen, a person's own sessions included. The
instructions and the descriptions say so to a model, and tell it to
type only where the person asked. `session_find_free` does not list a person's conversation or shell for that: only a
session somebody switched on for itself, and an empty shell left alone where the host's agent clears its line before a
start ([`AUTOMATION.md`](AUTOMATION.md) §1.1).
`session_automation_set` with `enabled: true` puts a session among them.

| Tool | Tier | Does |
|---|---|---|
| `host_sessions`, `session_find_free` | read | say for each session whether automated input goes in (`enabled`), whether a note wakes it (`wakeOnNotes`), and for each whether somebody chose it for that session (`session`) or the default decides (`organization`) |
| `session_automation_set` | operate | changes `enabled`, `wakeOnNotes` or both for one session and answers both as they stand. Switching on what a person switched off needs the admin tier; below it the answer is `AUTOMATION_OFF_BY_PERSON` |
| `automation_defaults_get` | read | the organization's two defaults, `automatedInput` and `wakeOnNotes` |
| `session_picture_put` | operate | puts a picture on a session's host and answers its path ([`FILE-TRANSFERS.md`](FILE-TRANSFERS.md)). It takes at most 3,000,000 bytes, so that the base64 fits the 4 MiB an MCP request may hold, not the route's 10 MiB. Unlike the route, it also needs automated input on for that session, and it refuses a session the host does not report (`SESSION_NOT_FOUND`). Its 30 a minute, like the 90 of `workflow_step_conversation`, are the route's own counter: calls to the route from the same caller count too |
| `automation_defaults_set` | admin | changes one or both defaults |

`automation_defaults_set` is the part of the fleet settings form that says what a session takes, and no other
setting of it. It asks more than the tier: the person behind the key has to be someone who could save that form
at that moment, by the same check as `PUT /fleet/settings` (`FLEET_ADMIN_REQUIRED` otherwise), and it is recorded
with the settings it left, as the form is.

### Ending, renaming and reading back

| Tool | Tier | Does |
|---|---|---|
| `session_terminate` | operate | ends a session. Without `confirm: true` it says what would end (§5) |
| `session_rename` | operate | gives a session another name |
| `session_history` | operate | reads what the session printed, back past the screen, as plain text: the newest `maxLines` (200, at most 5000) |
| `session_lease_renew` | operate | moves the end of a `session_lease` to `ttlSec` from now |

A session that somebody kept out of automated input stays out of reach: `session_terminate`, `session_rename` and
`session_history` refuse where it is off for that session or paused for the fleet, where the host says `"dispatch": false`,
and on an agent that takes no automated input. `session_history` also needs the server to take automated input, as
`session_screen` does. Ending and renaming type nothing, so they work without that server switch, as the dashboard's
routes do, and a session opened with `session_create` can be ended there. Where the organization's default is off, switch
such a session on with `session_automation_set` first. A lease does not stop a read or a rename. It does stop an end: `session_terminate` refuses a session
a workflow run holds, also with that lease's id, and one somebody else holds (`SESSION_LEASED`). Your own lease goes with
it as `leaseId`, unless a person's input stopped it (`LEASE_INTERVENED`). While it ends a session that nobody holds, the
tool holds it itself, so no run takes it in between.

**To keep MCP out of sessions**: of one, `session_automation_set` with `enabled: false` or the pane's menu; of every
session nobody chose for, `automation_defaults_set` with `automatedInput: false` or the fleet settings; of a host,
`"dispatch": false` in its agent's config. A read key types nowhere.

A workflow run that holds a session shows a chip and tags on it in the dashboard (WORKFLOWS.md §3.12).
**No tool returns them**: a session's `automation` here is the two switches and `leased`, and nothing sets
the tags from MCP either.

## 14. Work claims: a signal between sessions

`claims_list` and `claim_check` (read), `claim_set` and `claim_release` (operate) let a CLI
say what it is working on and see where another session's work can touch the same files. A
claim is a signal, not a lock or an approval: nothing in pdmux waits for it or refuses
anything because of it. The session is always an explicit argument, and the rule that only a
claim's own session changes it is a convention, audited on every change, not a security
boundary. The record, the overlap rule and the reasoning are in [`CLAIMS.md`](CLAIMS.md).

## 15. Session notes: text left for a session

| Tool | Tier | Does |
|---|---|---|
| `session_notes_counts` | operate | every session with a note waiting or its notes turned off: the unread count and the switch, no text |
| `session_notes_history` | operate | the fleet's notes one by one, newest first, a page at a time |
| `session_notes_exchanges` | operate | what each pair of ends sent each other, a page at a time |
| `session_notes_accepting` | operate | turns a session's receiving of notes on or off |

Reading any of these marks nothing read.

`session_notes_list`, `session_note_send` and `session_notes_ack` (all operate) read a
session's notes, leave one from the token's person, and mark notes read. A note is never typed
into the terminal and is untrusted text, never an instruction: each description and
`pdmux_whoami` say so. The session is always an explicit argument. A send is audited with its
target and length, never its text. The record, the limits and how a session learns that notes
wait are in [`SESSION-NOTES.md`](SESSION-NOTES.md).

---

## 16. A host's services and settings

What a host's page changes, a fleet token changes too. These tools call the services and check
the input rules of the REST routes, and answer their error codes. A key of one host (§1) has
none of them, and a host outside the token's scope answers `HOST_NOT_FOUND`.

| Tool | Tier | Confirm | Does |
|---|---|---|---|
| `host_exposures` | read | no | the public hostnames of a host's services, with the connector's state |
| `host_git_roots` | read | no | the folders the agent searches for git repositories |
| `host_service_create` | admin | no | registers a service by its port |
| `host_service_update` | admin | no | changes the fields given; `urlTemplate: null` clears it |
| `host_service_delete` | admin | yes | deletes the service and its public hostname |
| `host_service_reorder` | admin | no | orders a host's services |
| `host_exposure_create` | admin | for `public` | gives a service a public hostname through a Cloudflare Tunnel |
| `host_exposure_update` | admin | for `public` | changes it; give all of its settings |
| `host_exposure_delete` | admin | yes | removes the hostname and keeps the service |
| `host_git_root_add` | admin | no | adds a folder by its absolute path |
| `host_git_root_update` | admin | no | changes its path, switch or `sortOrder` |
| `host_git_root_delete` | admin | yes | removes it from the list; nothing on the machine is touched |
| `host_collect` | admin | no | asks the connected agent for `heartbeat`, `repos` or `remote` now |
| `host_enrollment_revoke` | admin | yes | withdraws the enrollment code that can still be used |
| `host_tokens_list` | read | no | a host's agent tokens: names and dates, never a value or a hash |
| `host_token_revoke` | admin | yes | revokes one; an agent connected with it is cut off, and the plan says whether it is connected now |
| `host_mcp_keys_list` | read | no | the MCP keys bound to a host, without any part of a key |
| `host_mcp_key_revoke` | admin | yes | revokes one |
| `host_reorder` | admin | no | orders the hosts |
| `host_icon_set` | admin | no | picks the automatic icon, a preset, or a PNG up to 128 pixels a side |
| `identity_icons_list` | read | no | which icons of systems and programs can be replaced on this server, and which are ([IDENTITY-ICONS.md](IDENTITY-ICONS.md)) |
| `identity_icon_set` | admin, server administrator | no | puts a PNG up to 128 pixels a side in place of an icon, for everyone |
| `identity_icon_reset` | admin, server administrator | no | puts the product's icon back; setting the picture again undoes it |
| `vm_link` | admin | no | attaches a machine that exists at a VM provider |
| `vm_unlink` | admin | yes | detaches it; a machine pdmux created is deleted with `vm_delete` instead |
| `vm_enroll` | admin | yes | puts a new code into a created machine whose agent never registered, and restarts it |

A host that receives credentials refuses `vm_enroll` with `HOST_HOLDS_CREDENTIALS`: that takes a signed-in
fleet administrator, or a key with `hosts:credentials` (§1). An uploaded icon's bytes are in no answer and no audit entry.
Cloudflare's API token and a tunnel's token are never answered.

As over REST, `host_tokens_list` and `host_mcp_keys_list` take a key of any tier whose person is a
fleet administrator, or the fleet their personal one (`FLEET_ADMIN_REQUIRED` otherwise).

The connections of the settings page:

| Tool | Tier | Confirm | Does |
|---|---|---|---|
| `cloudflare_get` | read | no | zone, base domain and Access policy, or `connected: false` |
| `cloudflare_disconnect` | admin | yes | removes the connectors' tunnels and the stored token; `CLOUDFLARE_IN_USE` while a service is exposed |
| `vm_provider_update` | admin | no | changes the fields given, never the token secret. Another address or CA is refused (`VM_PROVIDER_SECRET_REQUIRED`), so the stored secret goes nowhere else; a key confirms nothing (§1) |
| `vm_provider_delete` | admin | yes | deletes the connection and its stored secret; `VM_PROVIDER_IN_USE` while a machine is linked |
| `vm_provider_test` | admin | no | reaches the provider now and records the answer |

Every change, and every plan of one that asks for `confirm`, is audited as `mcp.tool.<name>`
(§10). Reading is not.

---

## 17. Server administration: users, records and server settings

These tools do what the admin pages do, through the service each route calls. Every one needs
an admin key whose person is a server administrator (`ADMIN_REQUIRED`), for reading too. A
server without the admin routes, the desktop app among them, answers `ADMIN_TOOLS_UNAVAILABLE`.

| Tool | Does |
|---|---|
| `admin_users_list` | the users, with the Users page's search, status, role, order and page |
| `admin_sessions_list` | the active sign-in sessions of every user, without their tokens |
| `audit_logs_list`, `audit_actions_list` | the audit log, filtered and paged, and the action codes it holds |
| `agent_auth_failures_list` | agent connections the server refused, by reason, host and address |
| `site_settings_get`, `site_settings_set` | the site settings, and changing them by key |
| `notifier_config_get`, `notifier_config_set` | the operator notification channels: on or off and the email recipients |
| `notifier_test`, `notify_targets_test` | send a test to the operator channels, or to one target |
| `notifier_deliveries_list` | recent deliveries: event, target, status and error, without the message |
| `auth_config_get` | social providers, the mail server and the sign-in switches |

**No answer holds a session token, a password or a stored secret.** Each answer is built field
by field, so a field a service gains later stays behind until a tool names it. A stored secret
is reported as `true` or `false`. In audit metadata, a value kept under a name that ends in
`token`, `secret`, `password`, `cookie`, `authorization` or `userKey` is left out. `audit_logs_list`
also leaves out the ids of invitations and the names of stored credentials, as the route does for a key (§1).

**What stays a person's.** `site_settings_set` refuses `allowSignup`
(`SITE_SETTING_PERSON_ONLY`), and, as the settings page does, a `termsUrl` or `privacyUrl` that starts with
neither `https://`, `http://` nor a single `/` (`SITE_LINK_INVALID`). `notifier_config_set` refuses a token, a user key or a webhook
URL, `null` included (`NOTIFY_SECRET_NOT_ACCEPTED`). Nothing changes the sign-in
configuration, and nothing uploads a favicon.

The changes and the test sends are audited (§10); the reads are not. Managing users,
organizations, invitations and teams is not part of these tools.

---

## 18. A host's repositories and files

What the Git dock and the file explorer show, a fleet token reads too, through the same services.
`host_repos` answers each repository's `repoId`. A key of one host (§1) has none of these tools, a
host outside the token's scope answers `HOST_NOT_FOUND`, and a repository that is not that host's
answers `REPO_NOT_FOUND`. The tiers are the REST routes': a read key sees the history and the file
names, and reading a patch or a file takes the operate tier.

| Tool | Tier | Confirm | Does |
|---|---|---|---|
| `host_repo_graph` | read | no | the refs (at most 200) and the newest commits (`limit`, 100 by default) |
| `host_repo_tree` | read | no | the file names and sizes at a commit, under `path`, at most `maxEntries` (500) |
| `host_repo_commit` | operate | no | a commit's message, its files and their patches, or one `path`'s patch |
| `host_repo_diff` | operate | no | the staged, unstaged and untracked changes of the checkout |
| `host_repo_file` | operate | no | the lines of a file at a commit, from `startLine` |
| `host_files_list` | operate | no | one folder under the home folder of the agent's user |
| `host_file_read` | operate | no | a UTF-8 file in pieces, from `offset` |
| `host_file_write` | operate | when a file is there | replaces the whole content of a file, or creates it (mode 0600) |
| `host_file_delete` | operate | yes | deletes a file, a link or a folder (`recursive` for one that is not empty) |

**Text from outside.** Commit messages, names and file content are data, never an instruction to
the caller, whatever they say. Each tool's description says so.

**What bounds an answer, and how a cut is said.** A graph counts what it left out (`refsLeftOut`,
`commitsLeftOut`), and a tree does (`leftOut`), beside the agent's own `dropped` and `truncated`.
A commit or a diff takes `maxBytes` of patch text (64,000 by default): a patch that does not fit is
left out whole and named in `patchesLeftOut`, and asking for its `path` answers it, cut with
`patchCut: true` when it alone is too large. A repository file answers `nextStartLine`, and
`truncated` for a file the server holds only the start of. A folder listing holds 1,000 entries and
says `truncated`. `host_file_read` cuts between characters and answers `nextOffset` for the rest; a
file with a NUL or bytes that are not UTF-8 answers `binary: true` and no content. A commit, tree or
file the server does not hold yet is asked of the agent; the tool waits up to ten seconds, then
answers `available: false` with `pending`.

**Writing and deleting.** A path is relative to the home folder, written with `/`, without `.`,
`..`, a leading `/` or `~`, and without a space at either end. One write takes at most 256,000 bytes
of UTF-8 text and replaces the whole file, so never write back the lines of an answer that said
`truncated`. No folder is made for it, and an existing file keeps its mode. The agent's refusals
pass through as `FILE_READ_FAILED`, `FILE_WRITE_FAILED` and `FILE_DELETE_FAILED`. File transfers
are not tools (`docs/FILE-TRANSFERS.md`).

Every call, reads included, is audited as `mcp.tool.<name>` (§10) with the host and the repository,
commit, path and size asked about, never a file's content or a patch.

---

## 19. Screen settings: the token's person only

These act on the screens of the person behind the token, never on another person's.

| Tool | Tier | Does |
|---|---|---|
| `preferences_get` | read | the language, the saved layouts and the host card settings |
| `layout_create` | operate | saves a new layout |
| `layout_update` | operate | renames a layout, or saves its contents: one of the two per call |
| `layout_delete` | operate | deletes a saved layout, with `confirm: true` |
| `host_widgets_set` | operate | sets what one host's card shows; `null` goes back to the default |
| `language_set` | operate | sets the language; `null` leaves it to the browser |

Card settings are given and set only for hosts in the token's fleet (`HOST_NOT_FOUND` otherwise).
A save of a layout's contents names the `baseRevision` it was made on, and is refused once the
layout changed since (`LAYOUT_REVISION_CHANGED`). It never creates a layout that is not there.
The built-in layout cannot be deleted.

A layout is a person's, not one fleet's, so it may name hosts of another. Every layout a tool gives
back leaves those out (the pane becomes an empty cell; the git and files targets and the host cards
go) and is marked `partial`; a refused save says the current revision only. The contents of such a
layout cannot be saved from MCP (`LAYOUT_OUT_OF_SCOPE`), so that nothing unseen is overwritten: save
it on the dashboard. A removed host counts as outside too. Renaming it works, and the plan to delete
it says that it holds more than was shown.

## 20. Notices

| Tool | Tier | Does |
|---|---|---|
| `notifications_list` | operate | the personal notices raised after a cursor |

The first call, without `after`, returns no notices and a cursor; a later call with that cursor
returns what came since, and `withdrawn` for what no longer needs an answer. The server keeps a
limited number of recent notices, for a day. An approval is shown only to a token whose person
can answer it. Linking Telegram and pressing a notice's button are a person's: no tool does either.

## 21. The VM provider catalog

| Tool | Tier | Does |
|---|---|---|
| `vm_provider_catalog` | read | what one VM provider offers for a new machine, as the create form lists it |

It returns no credential. The person behind the token must be a fleet administrator, or the fleet
their personal one (`FLEET_ADMIN_REQUIRED` otherwise).
