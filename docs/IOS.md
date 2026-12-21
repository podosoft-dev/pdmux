# PDMux for iPhone and iPad

The SwiftUI client offers two connections. A PDMux server provides accounts, workspaces, host metrics, Git history, and agent-backed terminals. Direct SSH opens a host shell using the host's own credentials.

## Run in Xcode

Open the project under `apps/ios/PDMux.xcodeproj`, choose the **PDMux** scheme, and run on an iPhone, iPad, or iPhone Duo simulator. The deployment target is iOS and iPadOS 26. Use Xcode 27.1 or later for iPhone Duo.

Keep Xcode's default simulator signing enabled. The app uses Keychain for its signed server session, and an unsigned simulator build cannot store it. SwiftTerm is pinned in the project and its dependencies are pinned in `Package.resolved`.

## Connect to a host

Choose **Direct SSH** on the start screen or in the signed-in workspace menu. Enter a host, port, and username and authenticate with its password or an app-generated Ed25519 key. For public-key authentication, copy the generated public key and add it to the SSH account before connecting. The private key stays in the device's Keychain.

Compare the SHA-256 host fingerprint with one supplied by the administrator on the first connection. A different key at the same address and port blocks the connection. Clear the saved key only after confirming the host's key rotation through a trusted channel.

When a connection fails, the form says why: the host was not found, refused the connection, did not answer in time, hung up, rejected the sign-in, does not take that kind of sign-in, or opened no shell. Where the reason alone does not tell, a second line names the step: connecting, checking the host key, signing in, or opening the shell. The app never shows or records what the host sent with an error.

## Connect to a PDMux server

The server must include the mobile authentication endpoints and browser approval page. Enter its HTTPS origin, complete the server's sign-in and approval flow, and choose a workspace from the Hosts toolbar. The iOS session uses the same account and workspace permissions as the web dashboard.

With the keyboard open, tap **Paste** in the key row or use the long-press menu to paste text. The app pastes the first text item without adding Return. Line breaks already in that text can run commands in a shell that does not support bracketed paste.

Use **New Terminal Session** to choose a PDMux session on a supported agent, a named tmux session on a host with tmux, or a plain terminal. The first two can stay on the remote host after the app disconnects. A plain terminal or direct SSH connection ends when its connection closes. A separate named session on the SSH host can keep the work running there.

The terminal key bar follows the terminal pane's safe area and appears while that pane has keyboard focus. Wider panes show individual arrow keys. Narrow panes group optional keys in menus and keep Delete reachable. Keyboard and session actions are in the system navigation toolbar.

In a PDMux session the host answers a program that asks for the cursor position or the kind of terminal, so the app sends no answer of its own. In tmux, a plain terminal, and direct SSH the app's terminal answers.

### What a program copies

Text that a program copies with OSC 52, as a coding CLI does for a plain drag in its fullscreen view, goes to the device's clipboard, under the rule the web dashboard follows:

- **Only while you use that terminal.** The app takes a copy within ten seconds of a key, a paste, the key bar, or a mouse button there. Scrolling with the wheel, a pointer that only passes over, and what the terminal answers to a program by itself do not count, so a host cannot change the clipboard of an idle device. A scroll that the terminal turns into arrow keys does count.
- **From a PDMux server** the text arrives as a frame of its own for the one screen in use ([CONTRACTS.md](CONTRACTS.md)). A copy left in the output, by an older agent or by tmux, is ignored.
- **From a direct SSH host** the app reads the sequence in the output. Text over 256 KiB or that is not UTF-8 is dropped whole, and control characters other than tabs and line breaks are removed.
- **Writing only.** A request to read the clipboard is never answered.

The Debug build can also run the UI with local demo data. Add `--demo` to the scheme's launch arguments or pass it as the last argument to `xcrun simctl launch <device> dev.podosoft.pdmux.ios --demo`.

## Web and desktop coverage

| Workflow | Existing web and desktop | iOS |
|---|---|---|
| Before sign-in | Web offers the configured server's sign-in and account recovery. Desktop starts a passwordless local workspace and can connect to a PDMux server. | Choose an HTTPS server and use its browser authentication flow, or open Direct SSH with the host account. |
| Session and workspace | Both editions use server roles and account settings. Desktop also has a separate local profile. | Keychain session restoration, workspace selection, logout, and browser access to server account settings. |
| Terminals | Persistent PDMux and tmux sessions, temporary shells, shared layouts, multiple panes, and session management. | Choose all three terminal types, open existing sessions, reattach to persistent sessions, and use a single focused terminal. Text that a program copies with OSC 52 reaches the clipboard. Shared layouts, multi-pane editing, and session management still need native views. |
| Hosts and metrics | Host enrollment, services, integrations, history charts, and resource and agent details. | Host list, connection status, and current CPU, memory, and disk values. Host editing, history charts, and configuration still need native views. |
| Git and files | Commit graph, diffs, file explorer, previews, and file transfers. | Repository list and recent commits. Graph, diffs, and file tools are available from the web dashboard. |
| Local runtime | Desktop bundles the API, SQLite, local agent, backups, and local-to-server sync. | Direct SSH connects to a remote operating system. Local runtime and workspace sync are desktop capabilities. |

In a signed-in workspace, **Open Web Dashboard** opens the selected server in the system browser for workflows that still need an iOS view. The browser uses the server's ordinary authentication.

## Notifications

The iOS app does not show notifications yet. The plan, reading the same personal notice feed
as the web and desktop clients and a push channel for when the app is closed, is in
[NOTIFICATIONS.md](NOTIFICATIONS.md#phones).

## Run the tests

```sh
xcodebuild test -project apps/ios/PDMux.xcodeproj -scheme PDMux -destination 'platform=iOS Simulator,name=iPhone 17'
```

Without Xcode open, add `-skipPackagePluginValidation`: SwiftTerm builds with a plug-in that Xcode otherwise asks you to trust. The tests of a direct SSH connection need an `sshd` that takes only public keys, and are skipped without one. `PDMUX_TEST_SSH` holds its port, the user, and the path of its `authorized_keys`, separated by semicolons; give it to `xcodebuild` as `TEST_RUNNER_PDMUX_TEST_SSH`. `.github/workflows/ios.yml` does this for every pull request that changes the app.

## Verify on a device

Use a disposable host and session.

- Open an existing session, type a command, and check its output. Use both hardware Backspace and the key bar's Delete button. Test Korean composition, copy and paste, a copy made by a program, external keyboard shortcuts, and scrolling in a shell and fullscreen TUI.
- Create each supported session type and check whether it stays on the host after detaching.
- Fold and unfold an iPhone Duo while the session is open. Check that the same session and its output are still present. Repeat with the onscreen keyboard open. Resize an iPad window and check the same behavior.
- Switch Wi-Fi or background the app and return. In a persistent session, confirm the same program responds by checking work that was created before disconnect.
- Sign out, verify the app returns to the connection screen, and sign in again.
- On an isolated SSH host, test the initial fingerprint, password and Ed25519 authentication, a wrong password, and a changed host key.

A physical-device build requires selecting a development team and a provisioning profile for the iOS bundle identifier in Xcode.
