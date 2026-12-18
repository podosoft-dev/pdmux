# PDMux for iPhone and iPad

The SwiftUI client offers two connections. A PDMux server provides accounts, workspaces, host metrics, Git history, and agent-backed terminals. Direct SSH opens a host shell using the host's own credentials.

## Run in Xcode

Open the project under `apps/ios/PDMux.xcodeproj`, choose the **PDMux** scheme, and run on an iPhone, iPad, or iPhone Duo simulator. The deployment target is iOS and iPadOS 26. Use Xcode 27.1 or later for iPhone Duo.

Keep Xcode's default simulator signing enabled. The app uses Keychain for its signed server session, and an unsigned simulator build cannot store it. SwiftTerm is pinned in the project and its dependencies are pinned in `Package.resolved`.

## Connect to a host

Choose **Direct SSH** on the start screen or in the signed-in workspace menu. Enter a host, port, and username and authenticate with its password or an app-generated Ed25519 key. For public-key authentication, copy the generated public key and add it to the SSH account before connecting. The private key stays in the device's Keychain.

Compare the SHA-256 host fingerprint with one supplied by the administrator on the first connection. A different key at the same address and port blocks the connection. Clear the saved key only after confirming the host's key rotation through a trusted channel.

## Connect to a PDMux server

The server must include the mobile authentication endpoints and browser approval page. Enter its HTTPS origin, complete the server's sign-in and approval flow, and choose a workspace from the Hosts toolbar. The iOS session uses the same account and workspace permissions as the web dashboard.

Use **New Terminal Session** to choose a PDMux session on a supported agent, a named tmux session on a host with tmux, or a plain terminal. The first two can stay on the remote host after the app disconnects. A plain terminal or direct SSH connection ends when its connection closes. A separate named session on the SSH host can keep the work running there.

The terminal key bar follows the terminal pane's safe area and appears while that pane has keyboard focus. Wider panes show individual arrow keys. Narrow panes group optional keys in menus and keep Delete reachable. Keyboard and session actions are in the system navigation toolbar.

The Debug build can also run the UI with local demo data. Add `--demo` to the scheme's launch arguments or pass it as the last argument to `xcrun simctl launch <device> dev.podosoft.pdmux.ios --demo`.

## Web and desktop coverage

| Workflow | Existing web and desktop | iOS |
|---|---|---|
| Before sign-in | Web offers the configured server's sign-in and account recovery. Desktop starts a passwordless local workspace and can connect to a PDMux server. | Choose an HTTPS server and use its browser authentication flow, or open Direct SSH with the host account. |
| Session and workspace | Both editions use server roles and account settings. Desktop also has a separate local profile. | Keychain session restoration, workspace selection, logout, and browser access to server account settings. |
| Terminals | Persistent PDMux and tmux sessions, temporary shells, shared layouts, multiple panes, and session management. | Choose all three terminal types, open existing sessions, reattach to persistent sessions, and use a single focused terminal. Text that a program copies with OSC 52 is ignored. Shared layouts, multi-pane editing, and session management still need native views. |
| Hosts and metrics | Host enrollment, services, integrations, history charts, and resource and agent details. | Host list, connection status, and current CPU, memory, and disk values. Host editing, history charts, and configuration still need native views. |
| Git and files | Commit graph, diffs, file explorer, previews, and file transfers. | Repository list and recent commits. Graph, diffs, and file tools are available from the web dashboard. |
| Local runtime | Desktop bundles the API, SQLite, local agent, backups, and local-to-server sync. | Direct SSH connects to a remote operating system. Local runtime and workspace sync are desktop capabilities. |

In a signed-in workspace, **Open Web Dashboard** opens the selected server in the system browser for workflows that still need an iOS view. The browser uses the server's ordinary authentication.

## Notifications

The iOS app does not show notifications yet. The plan, reading the same personal notice feed
as the web and desktop clients and a push channel for when the app is closed, is in
[NOTIFICATIONS.md](NOTIFICATIONS.md#phones).

## Verify on a device

Use a disposable host and session.

- Open an existing session, type a command, and check its output. Use both hardware Backspace and the key bar's Delete button. Test Korean composition, copy and paste, external keyboard shortcuts, and scrolling in a shell and fullscreen TUI.
- Create each supported session type and check whether it stays on the host after detaching.
- Fold and unfold an iPhone Duo while the session is open. Check that the same session and its output are still present. Repeat with the onscreen keyboard open. Resize an iPad window and check the same behavior.
- Switch Wi-Fi or background the app and return. In a persistent session, confirm the same program responds by checking work that was created before disconnect.
- Sign out, verify the app returns to the connection screen, and sign in again.
- On an isolated SSH host, test the initial fingerprint, password and Ed25519 authentication, and a changed host key.

A physical-device build requires selecting a development team and a provisioning profile for the iOS bundle identifier in Xcode.
