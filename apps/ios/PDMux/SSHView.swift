import CryptoKit
import NIOSSH
import Security
import SwiftUI

struct SSHView: View {
    private enum Method: Hashable { case password, appKey }

    @Environment(\.scenePhase) private var scenePhase
    @State private var host = ""
    @State private var port = "22"
    @State private var user = ""
    @State private var password = ""
    @State private var identity: Curve25519.Signing.PrivateKey?
    @State private var identityError = false
    @State private var method: Method = .password
    @State private var session = TerminalSession()
    @State private var showingShell = false
    @State private var forgettingKey = false

    private var endpoint: SSHEndpoint? { SSHEndpoint(host: host, port: port, user: user) }
    private var connecting: Bool { session.status == .connecting }

    private var authentication: SSHAuthentication? {
        switch method {
        case .password: password.isEmpty ? nil : .password(password)
        case .appKey: identity.map(SSHAuthentication.ed25519)
        }
    }

    var body: some View {
        ZStack {
            if showingShell {
                TerminalPane(session: session)
            } else {
                form
            }
        }
        .navigationTitle(showingShell ? Text(endpoint?.label ?? "") : Text("ssh.title"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if showingShell { TerminalActions(session: session) }
        }
        .onChange(of: session.status) {
            if session.status == .ready {
                showingShell = true
                password = ""
            }
        }
        .onChange(of: session.target) {
            if session.target == nil { showingShell = false }
        }
        .onChange(of: scenePhase) {
            if scenePhase == .background {
                session.dismissKeyboard()
                session.pause()
                password = ""
            }
        }
        .onDisappear {
            session.close()
            password = ""
        }
        .confirmationDialog("ssh.forget.title", isPresented: $forgettingKey, titleVisibility: .visible) {
            if let endpoint {
                Button("ssh.forget.action", role: .destructive) {
                    UserDefaults.standard.removeObject(forKey: endpoint.trustKey)
                    session.close()
                }
            }
        } message: {
            Text("ssh.forget.description")
        }
    }

    private var form: some View {
        Form {
            Section {
                TextField("ssh.host", text: $host)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("ssh-host")
                TextField("ssh.port", text: $port)
                    .keyboardType(.numberPad)
                    .accessibilityIdentifier("ssh-port")
                TextField("ssh.user", text: $user)
                    .textContentType(.username)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("ssh-user")
            } header: {
                Text("ssh.destination")
            }
            .disabled(connecting)

            Section("ssh.authentication") {
                Picker("ssh.authentication", selection: $method) {
                    Text("ssh.method.password").tag(Method.password)
                    Text("ssh.method.key").tag(Method.appKey)
                }
                if method == .password {
                    SecureField("ssh.password", text: $password)
                        .textContentType(.password)
                        .accessibilityIdentifier("ssh-password")
                } else {
                    identityControls
                }
            }
            .disabled(connecting)

            if let endpoint, let failure = session.sshFailure {
                verification(failure, endpoint: endpoint)
            }

            Section {
                if connecting {
                    HStack {
                        ProgressView()
                        Text("terminal.connecting")
                        Spacer()
                        Button("action.cancel") { session.close() }
                    }
                } else {
                    Button("ssh.connect", systemImage: "terminal") {
                        if let endpoint, let authentication { connect(endpoint, authentication) }
                    }
                    .disabled(endpoint == nil || authentication == nil || requiresHostKeyDecision)
                }
            }
        }
        .onChange(of: endpoint?.trustKey) { if !connecting { session.close() } }
        .onChange(of: method) {
            password = ""
            identityError = false
            if method == .appKey {
                do { identity = try SSHIdentity.load() }
                catch { identityError = true }
            }
        }
    }

    private var requiresHostKeyDecision: Bool {
        switch session.sshFailure {
        case .newHostKey, .hostKeyChanged: true
        default: false
        }
    }

    @ViewBuilder private var identityControls: some View {
        if let identity {
            let publicKey = String(openSSHPublicKey: NIOSSHPrivateKey(ed25519Key: identity).publicKey)
            Button("ssh.key.copy", systemImage: "document.on.document") {
                UIPasteboard.general.string = "\(publicKey) PDMux"
            }
            Text("ssh.key.install").font(.footnote).foregroundStyle(.secondary)
        } else {
            Button("ssh.key.generate", systemImage: "key") {
                do { identity = try SSHIdentity.generate() }
                catch { identityError = true }
            }
        }
        if identityError { Text("connection.credentialsError").foregroundStyle(.red) }
    }

    @ViewBuilder private func verification(_ failure: SSHFailure, endpoint: SSHEndpoint) -> some View {
        switch failure {
        case .newHostKey(let fingerprint):
            Section("ssh.key.firstContact") {
                Text(fingerprint).font(.footnote.monospaced()).textSelection(.enabled)
                Text("ssh.key.verify").font(.footnote).foregroundStyle(.secondary)
                Button("ssh.key.trust", systemImage: "checkmark.shield") {
                    guard let authentication else { return }
                    UserDefaults.standard.set(fingerprint, forKey: endpoint.trustKey)
                    connect(endpoint, authentication)
                }
                .disabled(authentication == nil)
            }
        case .hostKeyChanged(let expected, let presented):
            Section("ssh.key.changed") {
                LabeledContent("ssh.key.stored", value: expected)
                LabeledContent("ssh.key.presented", value: presented)
                Button("ssh.forget.action", role: .destructive) { forgettingKey = true }
            }
        default:
            SSHFailureSection(failure: failure)
        }
    }

    private func connect(_ endpoint: SSHEndpoint, _ authentication: SSHAuthentication) {
        host = endpoint.host
        user = endpoint.user
        session.openSSH(endpoint: endpoint, authentication: authentication)
    }
}

struct SSHFailureSection: View {
    let failure: SSHFailure

    var body: some View {
        Section {
            Label(LocalizedStringKey(failure.message), systemImage: "exclamationmark.triangle")
        } footer: {
            if let step = failure.step { Text(LocalizedStringKey(step.message)) }
        }
    }
}

extension SSHFailure {
    /// The key of the sentence that says what went wrong.
    var message: String {
        switch self {
        case .newHostKey: "ssh.key.firstContact"
        case .hostKeyChanged: "ssh.key.changed"
        case .unknownHost: "ssh.unknownHost"
        case .refused: "ssh.refused"
        case .timedOut: "ssh.timedOut"
        case .closed: "ssh.closed"
        case .signInRejected: "ssh.signInRejected"
        case .signInMethodRejected: "ssh.signInMethodRejected"
        case .shellRejected: "ssh.shellRejected"
        case .overloaded: "ssh.overloaded"
        case .failed: "ssh.connectionError"
        }
    }

    /// Where it went wrong, when the kind does not say so.
    var step: SSHStep? {
        switch self {
        case .timedOut(let step), .closed(let step), .failed(let step): step
        default: nil
        }
    }
}

extension SSHStep {
    /// The key of the sentence that says where a connection stopped.
    var message: String {
        switch self {
        case .connecting: "ssh.step.connecting"
        case .hostKey: "ssh.step.hostKey"
        case .signIn: "ssh.step.signIn"
        case .shell: "ssh.step.shell"
        }
    }
}

private enum SSHIdentity {
    private static let query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "dev.podosoft.pdmux.ios.ssh",
        kSecAttrAccount as String: "ed25519",
    ]

    static func load() throws -> Curve25519.Signing.PrivateKey? {
        let request = query.merging([kSecReturnData as String: true]) { current, _ in current }
        var item: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw APIError.keychain(status) }
        return try Curve25519.Signing.PrivateKey(rawRepresentation: data)
    }

    static func generate() throws -> Curve25519.Signing.PrivateKey {
        if let existing = try load() { return existing }
        let key = Curve25519.Signing.PrivateKey()
        let item = query.merging([
            kSecValueData as String: key.rawRepresentation,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]) { current, _ in current }
        let status = SecItemAdd(item as CFDictionary, nil)
        guard status == errSecSuccess else { throw APIError.keychain(status) }
        return key
    }
}
