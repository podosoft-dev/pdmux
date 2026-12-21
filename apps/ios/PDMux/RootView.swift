import SwiftTerm
import SwiftUI
import UIKit

struct RootView: View {
    @Bindable var dashboard: Dashboard
    @Environment(\.scenePhase) private var scenePhase
    @State private var compactColumn: NavigationSplitViewColumn = .sidebar
    @State private var showingSSH = false

    var body: some View {
        Group {
            if dashboard.connected {
                workspace
            } else {
                connection
            }
        }
        .task { await dashboard.restore() }
        .sheet(isPresented: $showingSSH) {
            NavigationStack {
                SSHView()
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("action.close") { showingSSH = false }
                        }
                    }
            }
        }
        .onChange(of: dashboard.hostID) { dashboard.terminal.dismissKeyboard() }
        .onChange(of: dashboard.demo) {
            if dashboard.demo { compactColumn = .detail }
        }
        .onChange(of: scenePhase) {
            if scenePhase == .background { dashboard.terminal.pause() }
            if scenePhase == .active {
                dashboard.terminal.resume()
                Task { await dashboard.reload() }
            }
        }
    }

    private var connection: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("connection.server", text: $dashboard.server)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("server-origin")
                    if let error = dashboard.error { Text(error).foregroundStyle(.red) }
                    Button {
                        let window = UIApplication.shared.connectedScenes
                            .compactMap { $0 as? UIWindowScene }
                            .first { $0.activationState == .foregroundActive }?.keyWindow
                        if let window { Task { await dashboard.signIn(window: window) } }
                    } label: {
                        if dashboard.working {
                            HStack {
                                Label("connection.signIn", systemImage: "person.crop.circle")
                                Spacer()
                                ProgressView()
                            }
                        } else {
                            Label("connection.signIn", systemImage: "person.crop.circle")
                        }
                    }
                    .disabled(dashboard.working || dashboard.server.isEmpty)
                } header: {
                    Text("connection.title")
                } footer: {
                    Text("connection.description")
                }
                Section {
                    NavigationLink {
                        SSHView()
                    } label: {
                        Label("ssh.title", systemImage: "terminal")
                    }
                } footer: {
                    Text("ssh.entryHint")
                }
            }
            .navigationTitle("PDMux")
        }
    }

    private var workspace: some View {
        NavigationSplitView(preferredCompactColumn: $compactColumn) {
            List(selection: $dashboard.hostID) {
                if let error = dashboard.error {
                    Text(error).foregroundStyle(.red)
                }
                if dashboard.hosts.isEmpty, !dashboard.working {
                    ContentUnavailableView("dashboard.noHosts", systemImage: "server.rack")
                }
                ForEach(dashboard.hosts) { host in
                    NavigationLink(value: host.id) {
                        Label {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(host.label)
                                HostStatus(host: host)
                            }
                        } icon: {
                            Image(systemName: "server.rack").foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .navigationTitle("dashboard.hosts")
            .refreshable { await dashboard.reload() }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("dashboard.personal") { Task { await dashboard.selectWorkspace(nil) } }
                            .disabled(dashboard.workspaceID == nil || dashboard.working)
                        ForEach(dashboard.workspaces) { workspace in
                            Button(workspace.name) { Task { await dashboard.selectWorkspace(workspace.id) } }
                                .disabled(dashboard.workspaceID == workspace.id || dashboard.working)
                        }
                        Divider()
                        Button("dashboard.refresh", systemImage: "arrow.clockwise") { Task { await dashboard.reload() } }
                            .disabled(dashboard.working)
                        Button("ssh.title", systemImage: "terminal") { showingSSH = true }
                        if let origin = dashboard.api?.origin {
                            Link(destination: origin) {
                                Label("dashboard.openWeb", systemImage: "safari")
                            }
                        }
                        Button("connection.signOut", systemImage: "rectangle.portrait.and.arrow.right") { Task { await dashboard.signOut() } }
                            .disabled(dashboard.working || dashboard.demo)
                    } label: {
                        Label("dashboard.workspace", systemImage: "person.crop.circle")
                    }
                }
            }
        } detail: {
            if let host = dashboard.host {
                HostDetail(dashboard: dashboard, host: host)
                    .id(host.id)
            } else {
                ContentUnavailableView("dashboard.selectHost", systemImage: "server.rack")
            }
        }
        .navigationSplitViewStyle(.balanced)
    }
}

private struct HostStatus: View {
    let host: Host

    var body: some View {
        Label {
            if !host.enabled { Text("host.disabled") }
            else if host.connected && host.online { Text("host.connected") }
            else { Text("host.offline") }
        } icon: {
            Circle()
                .fill(host.enabled && host.online && host.connected ? .green : .secondary)
                .frame(width: 7, height: 7)
        }
        .font(.caption)
        .foregroundStyle(.secondary)
    }
}

private struct HostDetail: View {
    enum HostTab: Hashable { case overview, terminal, git }

    let dashboard: Dashboard
    let host: Host
    @State private var section: HostTab = .overview
    @State private var creating = false

    private var terminalIsOpen: Bool { dashboard.terminal.target?.hostID == host.id }
    private var showsTerminal: Bool { section == .terminal && terminalIsOpen }

    var body: some View {
        VStack(spacing: 0) {
            Picker("host.section", selection: $section) {
                Text("host.overview").tag(HostTab.overview)
                Text("host.terminal").tag(HostTab.terminal)
                Text("host.git").tag(HostTab.git)
            }
            .pickerStyle(.segmented)
            .padding([.horizontal, .bottom])
            switch section {
            case .overview:
                overview
            case .terminal:
                terminal
            case .git:
                GitView(host: host, api: dashboard.api)
            }
        }
        .navigationTitle(host.label)
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { if terminalIsOpen { section = .terminal } }
        .onChange(of: section) { if section != .terminal { dashboard.terminal.dismissKeyboard() } }
        .toolbar {
            if showsTerminal {
                TerminalActions(session: dashboard.terminal)
            }
        }
        .sheet(isPresented: $creating) {
            NewTerminalSheet(kinds: host.terminalKinds) { kind, name in
                dashboard.create(host: host, kind: kind, name: name)
            }
        }
    }

    private var overview: some View {
        List {
            Section {
                HostStatus(host: host)
                LabeledContent("metric.cpu") { metric(host.resource?.cpuPct) }
                LabeledContent("metric.memory") { metric(host.resource?.memPct) }
                LabeledContent("metric.disk") { metric(host.resource?.diskPct) }
            }
            Section {
                Button("terminal.sessions", systemImage: "terminal") { section = .terminal }
            }
        }
        .listStyle(.insetGrouped)
        .refreshable { await dashboard.reload() }
    }

    private func metric(_ value: Int?) -> Text {
        if let value { return Text((Double(value) / 100).formatted(.percent.precision(.fractionLength(0)))) }
        return Text("metric.unavailable").foregroundStyle(.secondary)
    }

    @ViewBuilder private var terminal: some View {
        if terminalIsOpen {
            TerminalPane(session: dashboard.terminal)
        } else {
            List {
                Section("terminal.sessions") {
                    if host.sessions.isEmpty {
                        Text("terminal.empty").foregroundStyle(.secondary)
                    }
                    ForEach(host.sessions) { session in
                        Button {
                            dashboard.open(host: host, session: session)
                        } label: {
                            LabeledContent {
                                Text((session.backend == "native" ? TerminalKind.native : .tmux).title)
                            } label: {
                                Label(session.name, systemImage: "terminal")
                            }
                        }
                        .disabled(!host.enabled || !host.connected || !Dashboard.validName(session.name))
                    }
                }
                Section {
                    Button("terminal.new", systemImage: "plus") {
                        creating = true
                    }
                    .disabled(!host.enabled || !host.connected)
                }
            }
            .listStyle(.insetGrouped)
            .refreshable { await dashboard.reload() }
        }
    }
}

private struct NewTerminalSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var kind: TerminalKind = .shell
    @State private var name = ""
    let kinds: [TerminalKind]
    let create: (TerminalKind, String) -> Void

    init(kinds: [TerminalKind], create: @escaping (TerminalKind, String) -> Void) {
        self.kinds = kinds
        self.create = create
        _kind = State(initialValue: kinds.first ?? .shell)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("terminal.kind", selection: $kind) {
                        ForEach(kinds, id: \.self) { available in
                            Text(available.title).tag(available)
                        }
                    }
                    .pickerStyle(.inline)
                } footer: {
                    Text(kind.description)
                }
                if kind != .shell {
                    Section {
                        TextField("terminal.name", text: $name)
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                    } footer: {
                        Text("terminal.nameHint")
                    }
                }
            }
            .navigationTitle("terminal.new")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("action.cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(kind == .shell ? "terminal.open" : "terminal.create") {
                        create(kind, name)
                        dismiss()
                    }
                    .disabled(kind != .shell && !Dashboard.validName(name))
                }
            }
        }
    }
}

struct TerminalActions: ToolbarContent {
    let session: TerminalSession

    var body: some ToolbarContent {
        ToolbarItemGroup(placement: .topBarTrailing) {
            Button(
                session.keyboardFocused ? "terminal.keyboard.hide" : "terminal.keyboard.show",
                systemImage: session.keyboardFocused ? "keyboard.chevron.compact.down" : "keyboard"
            ) {
                session.toggleKeyboard()
            }
            .disabled(!session.acceptsInput)

            Menu("terminal.actions", systemImage: "ellipsis") {
                if session.target?.kind == .native {
                    Button("terminal.pageUp", systemImage: "arrow.up") { session.scrollHistory(20) }
                    Button("terminal.pageDown", systemImage: "arrow.down") { session.scrollHistory(-20) }
                    Button("terminal.follow", systemImage: "scope") { session.followCursor() }
                    Divider()
                }
                Button("terminal.detach", systemImage: "rectangle.portrait.and.arrow.right") { session.close() }
            }
        }
    }
}

struct TerminalPane: View {
    let session: TerminalSession

    private var status: LocalizedStringKey {
        switch session.status {
        case .idle, .ended: "terminal.ended"
        case .ready: "terminal.connected"
        case .connecting: "terminal.connecting"
        case .reconnecting: "terminal.reconnecting"
        case .unavailable: session.sshFailure.map { LocalizedStringKey($0.message) } ?? "terminal.unavailable"
        case .restored: "terminal.restored"
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 3) {
                if let name = session.target?.name {
                    Text(name).font(.headline)
                } else {
                    Text(TerminalKind.shell.title).font(.headline)
                }
                Text(status)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.bottom, 10)

            VStack(spacing: 0) {
                TerminalSurface(session: session)
                    .id(session.instance)
                    .padding(8)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(Color(uiColor: .terminalBackground))
                if session.keyboardFocused && session.acceptsInput {
                    Divider()
                    TerminalKeys(surface: session.surface)
                }
            }
            .clipShape(.rect(cornerRadius: 16))
            .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(.quaternary).allowsHitTesting(false) }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .onDisappear { session.dismissKeyboard() }
    }
}

/// The system checks the advertised types without reading the clipboard until a tap.
private struct TerminalPasteKey: UIViewRepresentable {
    let surface: PDMuxTerminalView

    @MainActor
    final class Target: NSObject, UIPasteConfigurationSupporting {
        weak var surface: PDMuxTerminalView?
        var pasteConfiguration: UIPasteConfiguration? = UIPasteConfiguration(forAccepting: NSString.self)

        func canPaste(_ itemProviders: [NSItemProvider]) -> Bool {
            surface?.canReceivePaste?() == true && itemProviders.contains { $0.canLoadObject(ofClass: NSString.self) }
        }

        func paste(itemProviders: [NSItemProvider]) {
            // A newline between separate items could run the first as a command.
            guard let surface, surface.canReceivePaste?() == true,
                  let first = itemProviders.first(where: { $0.canLoadObject(ofClass: NSString.self) }) else { return }
            // Keep the original destination even if the row is reused while the text loads.
            first.loadObject(ofClass: NSString.self) { [weak surface] item, _ in
                guard let text = item as? String else { return }
                DispatchQueue.main.async { [weak surface] in surface?.pasteString(text) }
            }
        }
    }

    func makeCoordinator() -> Target { Target() }

    func makeUIView(context: Context) -> UIPasteControl {
        let configuration = UIPasteControl.Configuration()
        configuration.displayMode = .iconOnly
        let control = UIPasteControl(configuration: configuration)
        context.coordinator.surface = surface
        control.target = context.coordinator
        control.accessibilityIdentifier = "terminal-paste"
        control.accessibilityLabel = String(localized: "terminal.keys.paste")
        return control
    }

    func updateUIView(_ control: UIPasteControl, context: Context) {
        context.coordinator.surface = surface
    }
}

struct TerminalKeys: View {
    let surface: PDMuxTerminalView
    @State private var control = false

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 0) {
                modifiers
                Divider().frame(height: 20).padding(.horizontal, 4)
                arrow("terminal.keys.left", "arrow.left", surface.sendKeyLeft)
                arrow("terminal.keys.down", "arrow.down", surface.sendKeyDown)
                arrow("terminal.keys.up", "arrow.up", surface.sendKeyUp)
                arrow("terminal.keys.right", "arrow.right", surface.sendKeyRight)
                pasteKey
                deleteKey
            }
            HStack(spacing: 0) {
                modifiers
                Menu {
                    arrowActions
                } label: {
                    keyIcon("terminal.keys.arrows", "arrow.up.and.down.and.arrow.left.and.right")
                }
                pasteKey
                deleteKey
            }
            HStack(spacing: 0) {
                Menu {
                    Button("terminal.keys.escape") { surface.send([0x1b]) }
                    Button("terminal.keys.control") { toggleControl() }
                    Button("terminal.keys.tab") { surface.send([9]) }
                    Divider()
                    arrowActions
                } label: {
                    keyIcon("terminal.keys.special", "keyboard")
                }
                pasteKey
                deleteKey
            }
        }
        .font(.callout.weight(.medium))
        .buttonStyle(.borderless)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 4)
        .padding(.vertical, 2)
        .background(.bar)
        .environment(\.layoutDirection, .leftToRight)
        .onAppear { control = surface.controlModifier }
        .onReceive(NotificationCenter.default.publisher(for: .terminalViewControlModifierReset, object: surface)) { _ in
            control = false
        }
    }

    private var pasteKey: some View {
        TerminalPasteKey(surface: surface).frame(width: 44, height: 44)
    }

    private var arrowActions: some View {
        Group {
            Button("terminal.keys.left", systemImage: "arrow.left", action: surface.sendKeyLeft)
            Button("terminal.keys.down", systemImage: "arrow.down", action: surface.sendKeyDown)
            Button("terminal.keys.up", systemImage: "arrow.up", action: surface.sendKeyUp)
            Button("terminal.keys.right", systemImage: "arrow.right", action: surface.sendKeyRight)
        }
    }

    private func toggleControl() {
        surface.controlModifier.toggle()
        control = surface.controlModifier
    }

    private var modifiers: some View {
        HStack(spacing: 0) {
            Button { surface.send([0x1b]) } label: {
                Text("Esc").frame(minWidth: 44, minHeight: 44).contentShape(.rect)
            }
            .accessibilityLabel("terminal.keys.escape")
            Button(action: toggleControl) {
                Text("Ctrl")
                    .frame(minWidth: 44, minHeight: 44)
                    .background {
                        if control { Capsule().fill(.tint.opacity(0.16)).padding(4) }
                    }
                    .contentShape(.rect)
            }
            .accessibilityLabel("terminal.keys.control")
            .accessibilityAddTraits(control ? .isSelected : [])
            arrow("terminal.keys.tab", "arrow.right.to.line") { surface.send([9]) }
        }
        .fixedSize()
    }

    private var deleteKey: some View {
        arrow("terminal.keys.delete", "delete.left", surface.deleteBackward)
    }

    private func arrow(_ label: LocalizedStringKey, _ image: String, _ send: @escaping () -> Void) -> some View {
        Button(action: send) {
            keyIcon(label, image)
        }
    }

    private func keyIcon(_ label: LocalizedStringKey, _ image: String) -> some View {
        Label(label, systemImage: image)
            .labelStyle(.iconOnly)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(.rect)
    }
}

private struct GitView: View {
    let host: Host
    let api: PDMuxAPI?
    @State private var repositories: [Repository] = []
    @State private var failed = false

    var body: some View {
        List {
            if failed { Label("git.loadError", systemImage: "exclamationmark.triangle") }
            else if repositories.isEmpty { ContentUnavailableView("git.empty", systemImage: "point.topleft.down.to.point.bottomright.curvepath") }
            ForEach(repositories) { repo in
                NavigationLink {
                    CommitList(host: host, repo: repo, api: api)
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(repo.name)
                        if let branch = repo.headBranch { Text(branch).font(.caption).foregroundStyle(.secondary) }
                    }
                }
            }
        }
        .task(id: host.id) { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        do {
            repositories = try await api?.repositories(host: host) ?? []
            failed = false
        } catch {
            if !Task.isCancelled { failed = true }
        }
    }
}

private struct CommitList: View {
    let host: Host
    let repo: Repository
    let api: PDMuxAPI?
    @State private var commits: [Commit] = []
    @State private var failed = false

    var body: some View {
        List {
            if failed { Label("git.loadError", systemImage: "exclamationmark.triangle") }
            else if commits.isEmpty { ContentUnavailableView("git.noCommits", systemImage: "clock") }
            ForEach(commits) { commit in
                VStack(alignment: .leading, spacing: 4) {
                    Text(commit.subject)
                    Text("\(commit.sha.prefix(8))  \(commit.author)").font(.caption.monospaced()).foregroundStyle(.secondary)
                }
            }
        }
        .navigationTitle(repo.name)
        .task(id: repo.id) {
            do { commits = try await api?.commits(host: host, repo: repo) ?? [] }
            catch { if !Task.isCancelled { failed = true } }
        }
    }
}
