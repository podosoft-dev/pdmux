# Chat with a terminal's AI

**Chat** holds a session's AI messages and its notes in one place: a panel beside its terminal, and one page listing every session's chat ([Session notes](SESSION-NOTES.md) §2). A note stays in the mailbox. Its body is never pasted into a terminal. The optional wake-up still uses the fixed reminder described in [Session notes](SESSION-NOTES.md).

Open a session's chat with the chat button of its pane, or from the Chat page's list. To connect a running AI or to start one, use the new-conversation button at the head of that list (in its menu on a phone) and choose a host, an installed program and optionally a session name, model and working directory. A new terminal is a native session. The host must support native sessions and automated input. Starting a CLI can leave a session waiting for sign-in or folder trust. Open its terminal to finish setup.

## Before connecting

- Use an agent that advertises conversation support. Install the [activity hooks](AUTOMATION.md) for the account running the CLI. Restart the CLI after changing its hooks. Codex requires explicit trust in the hooks menu. Its shared background server cannot identify a terminal reliably. Chat starts Codex with `--no-daemon`. For an existing shared session, exit the CLI and use `codex --no-daemon resume` to select the thread before connecting. OpenCode needs the updated pdmux plugin.
- Enable automated input on the server and allow it for the session to send prompts or decisions. Creation also requires automated input by default in the host's fleet. Pauses, another holder's lease and a draft in the prompt can prevent input. Chat never changes those switches.
- A connection is shared by people who can operate that session. Connecting allows storage of **both sides** of future turns, including prompts typed directly at the terminal. Consider secrets in prompts and in the files an assistant quotes. No pre-connection transcript is imported.

## How messages travel

The CLI's hooks identify submitted prompts and final assistant text. Claude Code and Codex need versions that report the prompt and the last assistant message. OpenCode reports messages through its plugin. Tool output and terminal escape sequences are never scraped to infer replies. Progress comes from the session's activity report. The web app refreshes while visible. Search within a thread covers loaded messages; the list's search covers the messages kept.

For each event the agent first checks for an active connection without sending the body. A short-lived grant allows that event to be recorded for that session. The server rechecks the host, session creation time, program and CLI conversation identifier. A hook can miss a message if it times out, the host is offline or the CLI omits the text. Events are not queued for later replay. Long bodies are limited to 65,536 UTF-16 units.

Chat uses the audited terminal dispatch path. A receipt describes delivery. Only a CLI event puts a message in history. If delivery is uncertain, inspect the terminal before resending. A changed question invalidates its answer. Claude Code supports single-choice questions, a typed answer, one-time permission and denial where the agent recognizes the dialog. Use the terminal for other dialogs, truncated questions, multi-select, Codex and OpenCode decisions. Chat never selects a persistent grant.

## Retention and access

Signed-in operators can read, send, answer and disconnect. An API key can only with the extra permission `conversations:use` ([MCP.md](MCP.md) §1), over REST and MCP, and then only in the organization it was made in, or without one on its person's own machines. Disconnect stops capture without terminating the terminal. It is in the chat's menu. Reconnecting starts a separate history. The server stores message bodies in plain text in its database. Fleet administrators can set retention from 1 to 365 days, initially 30, in the menu of the Chat page's list. The policy of the host's owning scope applies. Shortening it can immediately delete older messages. Database backups and the CLI's local files have separate lifetimes.

In-app notices announce new replies, questions, approvals and disconnections without quoting a message. Open the conversation to inspect it. A terminal remains the place to resolve unsupported prompts, recover from uncertain delivery or diagnose a hook that is not reporting.
