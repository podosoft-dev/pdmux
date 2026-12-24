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

The web app serves the artwork locally. See the
[credits and licenses](../apps/web/static/identity/NOTICE.txt). Other entries
use neutral symbols, abbreviations or a generic terminal icon.
