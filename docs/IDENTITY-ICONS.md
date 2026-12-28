# Host and session icons

Host managers can choose an icon during registration, VM creation or host
editing. The choice applies to everyone who can see the host. Automatic
selection uses the reported operating system and, on Linux, the distribution
when known. Existing hosts start in automatic mode.

Choose a preset or upload a PNG, JPEG or WebP file up to 2 MiB and 4096 pixels
per side. The browser fits it into a 128-pixel square. The API checks the PNG
and stores a re-encoded copy without metadata. Resetting the icon removes the
picture and restores automatic selection.

Agent 0.1.59 adds distribution and session display hints. A recognized active
AI profile takes priority over the foreground program, followed by the shell.
Older agents can still supply activity information. Disconnected sessions
show a generic terminal. On Windows the agent follows a single verified
process chain from the live ConPTY shell. Multiple children or inaccessible
processes can leave just the shell visible. Short commands can finish between
reports. These hints never authorize input or change activity detection.

## What ships

The web app serves the artwork locally. Every file is kept as its owner
publishes it; see the
[credits, terms and checksums](../apps/web/static/identity/NOTICE.txt). Where
an owner publishes a separate picture for dark backgrounds, a dark screen uses
it. Entries without artwork use a neutral symbol, or two letters on a colour of
our own. A shipped picture that has no dark file and does not read on dark
surfaces (Debian, Git, Nushell, Neovim, tmux and Zsh) stands on a small light
patch there. An uploaded picture never gets one.

Logos whose owners require permission for this use, or whose terms we could not
confirm, are not shipped. That includes Ubuntu, Red Hat Enterprise Linux,
Fedora, CentOS, AlmaLinux, Arch Linux, Alpine Linux, openSUSE, Raspberry Pi OS,
macOS, Windows, PowerShell, Claude, Codex, Gemini CLI, Docker, Kubernetes,
Node.js, Bun, fish, htop, Elvish, Xonsh and Emacs.

## Pictures a server administrator sets

A server administrator can replace the icon of a system, shell, AI program or
program on their own server, under **Settings > Icons** in the admin area.
Device kinds cannot be replaced. Each icon takes one picture, and optionally a
second one for dark screens. Without the second one the first is used on both.
Everyone signed in to the server sees the pictures. Reset brings back the
shipped icon.

A terminal pane head follows its terminal theme: a dark terminal takes the dark
picture even on a light page, and a light terminal the general one.

Whoever uploads a picture is responsible for the right to show it.

A host's own uploaded picture comes first, then the administrator's picture for
the screen theme, then the shipped file, then the letters or symbol. A picture
that cannot be loaded falls to the next one. When the list of pictures cannot
be read, the shipped icons are shown.

Other people see a change when they next load the page.

The desktop app shows the pictures of the server it is signed in to, and those
of its own local server while it is not. It reads them through its local server
(`GET /desktop/server/identity-icons` and the picture route below it). When the
server cannot be reached, or is too old to have pictures, it shows the shipped
icons.

| Route | Who | Answer |
|---|---|---|
| `GET /identity-icons` | signed in | `{ icons: [{ key, theme, imageId }] }` |
| `GET /identity-icons/:key/:theme/:imageId` | signed in | `image/png`, cached privately and immutably; 404 `IDENTITY_ICON_NOT_FOUND` for a replaced id |
| `PUT /identity-icons/:key/:theme` | server administrator | body `{ image }`, a PNG data URL up to 128 pixels on each side; 400 `IDENTITY_ICON_INVALID` |
| `DELETE /identity-icons/:key/:theme` | server administrator | `{ removed }` |

Over MCP the same three are `identity_icons_list`, `identity_icon_set` and `identity_icon_reset`
([MCP.md](MCP.md)). The two changes need an admin key whose person is a server administrator.

`theme` is `light` (the general picture) or `dark`. Changes are recorded in the
audit log.
