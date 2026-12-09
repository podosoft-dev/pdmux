import AuthenticationServices
import SwiftUI

@main
struct PDMuxApp: App {
    @State private var dashboard = Dashboard()

    var body: some Scene {
        WindowGroup {
            RootView(dashboard: dashboard)
        }
    }
}

@MainActor
@Observable
final class Dashboard {
    var server = UserDefaults.standard.string(forKey: "serverOrigin") ?? ""
    var hosts: [Host] = []
    var workspaces: [Workspace] = []
    var workspaceID: String?
    var hostID: String?
    var error: String?
    var working = false
    private(set) var api: PDMuxAPI?
    private(set) var demo = false
    let terminal = TerminalSession()

    var connected: Bool { api != nil || demo }
    var host: Host? { hosts.first { $0.id == hostID } }

    func restore() async {
        guard api == nil, !demo else { return }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--demo") {
            demo = true
            let session = HostSession(name: "workspace", backend: "native", sessionId: "demo", tmuxId: nil)
            let host = Host(id: "mac", label: "Build Mac", online: true, connected: true, enabled: true,
                            resource: .init(cpuPct: 24, memPct: 53, diskPct: 36), sessions: [session],
                            terminal: .init(nativeSessions: true, screenProtocol: 1), diagnostics: nil)
            hosts = [
                host,
                Host(id: "linux", label: "Linux CI", online: true, connected: true, enabled: true,
                     resource: .init(cpuPct: 18, memPct: 44, diskPct: 36), sessions: [],
                     terminal: .init(nativeSessions: true, screenProtocol: 1), diagnostics: [.init(code: "mux.missing")]),
                Host(id: "archive", label: "Archive", online: false, connected: false, enabled: true,
                     resource: nil, sessions: [], terminal: nil, diagnostics: nil),
            ]
            hostID = host.id
            open(host: host, session: session)
            return
        }
        #endif
        guard let origin = try? PDMuxAPI.serverOrigin(server) else { return }
        do {
            if let token = try CredentialStore.load(origin: origin) {
                api = PDMuxAPI(origin: origin, token: token)
                await reload()
            }
        } catch {
            self.error = String(localized: "connection.credentialsError")
        }
    }

    func signIn(window: UIWindow) async {
        guard !working else { return }
        working = true
        error = nil
        defer { working = false }
        do {
            let origin = try PDMuxAPI.serverOrigin(server)
            let token = try await BrowserSignIn(window: window).signIn(origin: origin)
            try CredentialStore.save(token, origin: origin)
            server = origin.absoluteString
            UserDefaults.standard.set(server, forKey: "serverOrigin")
            let client = PDMuxAPI(origin: origin, token: token)
            api = client
            do { try await load(api: client) }
            catch { handle(error, api: client) }
        } catch APIError.invalidServer {
            self.error = String(localized: "connection.invalidServer")
        } catch APIError.keychain {
            self.error = String(localized: "connection.credentialsError")
        } catch APIError.status(404) {
            self.error = String(localized: "connection.unsupportedServer")
        } catch let failure as ASWebAuthenticationSessionError where failure.code == .canceledLogin {
            return
        } catch {
            self.error = String(localized: "connection.signInError")
        }
    }

    func reload() async {
        guard let api, !working else { return }
        working = true
        error = nil
        defer { working = false }
        do { try await load(api: api) }
        catch { handle(error, api: api) }
    }

    private func load(api: PDMuxAPI) async throws {
        async let memberOf = api.workspaces()
        async let active = api.activeWorkspace()
        async let hostList = api.hosts()
        let response = try await (memberOf, active, hostList)
        guard self.api?.token == api.token else { return }
        applyWorkspace(response.1)
        workspaces = response.0
        hosts = response.2
    }

    func selectWorkspace(_ id: String?) async {
        guard let api, !working, workspaceID != id else { return }
        working = true
        error = nil
        defer { working = false }
        do {
            try await api.selectWorkspace(id)
            applyWorkspace(id)
            try await load(api: api)
        } catch {
            handle(error, api: api)
        }
    }

    private func applyWorkspace(_ id: String?) {
        guard workspaceID != id else { return }
        terminal.close()
        hosts = []
        hostID = nil
        workspaceID = id
    }

    func signOut() async {
        guard let api, !working else { return }
        working = true
        defer { working = false }
        do { try await api.signOut() } catch {}
        clear(api: api)
    }

    private func handle(_ error: Error, api: PDMuxAPI) {
        if error as? APIError == .status(401) {
            clear(api: api)
            if self.error == nil { self.error = String(localized: "connection.expired") }
        } else {
            self.error = String(localized: "dashboard.loadError")
        }
    }

    private func clear(api: PDMuxAPI) {
        terminal.close()
        self.api = nil
        hostID = nil
        workspaceID = nil
        hosts = []
        workspaces = []
        error = nil
        do { try CredentialStore.remove(origin: api.origin) }
        catch { self.error = String(localized: "connection.credentialsError") }
    }

    func open(host: Host, session: HostSession) {
        guard Self.validName(session.name) else { return }
        terminal.open(TerminalTarget(hostID: host.id, name: session.name, kind: session.backend == "native" ? .native : .tmux,
                                     sessionId: session.sessionId, tmuxId: session.tmuxId, intent: "attach"), api: api)
    }

    func create(host: Host, kind: TerminalKind, name: String) {
        guard host.enabled, host.connected, host.terminalKinds.contains(kind) else { return }
        guard kind == .shell || Self.validName(name) else { return }
        terminal.open(TerminalTarget(hostID: host.id, name: kind == .shell ? nil : name, kind: kind, intent: "create"), api: api)
    }

    static func validName(_ name: String) -> Bool {
        name.range(of: #"\A[A-Za-z0-9_-]{1,32}\z"#, options: .regularExpression) != nil
    }
}
