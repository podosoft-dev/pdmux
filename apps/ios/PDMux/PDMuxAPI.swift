import AuthenticationServices
import CryptoKit
import Foundation
import Security

struct Workspace: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
}

struct Host: Decodable, Identifiable {
    struct Resource: Decodable {
        let cpuPct: Int?
        let memPct: Int?
        let diskPct: Int?
    }

    struct Terminal: Decodable {
        let nativeSessions: Bool
        let screenProtocol: Int?
    }

    struct Diagnostic: Decodable {
        let code: String
    }

    let id: String
    let label: String
    let online: Bool
    let connected: Bool
    let enabled: Bool
    let resource: Resource?
    let sessions: [HostSession]
    let terminal: Terminal?
    let diagnostics: [Diagnostic]?

    var terminalKinds: [TerminalKind] {
        var kinds: [TerminalKind] = []
        if terminal?.nativeSessions == true && terminal?.screenProtocol == 1 { kinds.append(.native) }
        if diagnostics?.contains(where: { $0.code == "mux.missing" }) != true { kinds.append(.tmux) }
        kinds.append(.shell)
        return kinds
    }
}

struct HostSession: Decodable, Identifiable, Equatable {
    let name: String
    let backend: String?
    let sessionId: String?
    let tmuxId: String?
    var id: String { sessionId ?? tmuxId ?? (backend ?? "tmux") + ":" + name }
}

struct Repository: Decodable, Identifiable {
    let id: String
    let name: String
    let headBranch: String?
}

struct Commit: Decodable, Identifiable {
    let sha: String
    let subject: String
    let author: String
    var id: String { sha }
}

private struct Graph: Decodable {
    let commits: [Commit]
}

enum APIError: Error, Equatable {
    case invalidServer
    case invalidResponse
    case status(Int)
    case authorizationFailed
    case keychain(OSStatus)
}

final class SameOriginSession: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        // Authenticated API requests are addressed directly to the selected server.
        completionHandler(nil)
    }
}

struct PDMuxAPI {
    let origin: URL
    let token: String

    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.timeoutIntervalForRequest = 15
        return URLSession(configuration: configuration, delegate: SameOriginSession(), delegateQueue: nil)
    }()

    static func serverOrigin(_ value: String) throws -> URL {
        guard var url = URLComponents(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme?.lowercased() == "https",
              let host = url.host, !host.isEmpty,
              url.user == nil, url.password == nil,
              url.path.isEmpty || url.path == "/",
              url.query == nil, url.fragment == nil else { throw APIError.invalidServer }
        url.scheme = "https"
        url.path = ""
        guard let origin = url.url else { throw APIError.invalidServer }
        return origin
    }

    func workspaces() async throws -> [Workspace] {
        try await get("api/auth/organization/list")
    }

    func activeWorkspace() async throws -> String? {
        struct SessionInfo: Decodable {
            struct Session: Decodable { let activeOrganizationId: String? }
            let session: Session
        }
        let value: SessionInfo? = try await get("api/auth/get-session")
        guard let value else { throw APIError.status(401) }
        return value.session.activeOrganizationId
    }

    func selectWorkspace(_ id: String?) async throws {
        let value: [String: Any] = ["organizationId": id.map { $0 as Any } ?? NSNull()]
        _ = try await request("api/auth/organization/set-active", body: value)
    }

    func hosts() async throws -> [Host] { try await get("api/hosts") }

    func repositories(host: Host) async throws -> [Repository] {
        try await get("api/hosts/\(host.id)/repos")
    }

    func commits(host: Host, repo: Repository) async throws -> [Commit] {
        let graph: Graph = try await get("api/hosts/\(host.id)/repos/\(repo.id)")
        return Array(graph.commits.prefix(30))
    }

    func signOut() async throws {
        _ = try await request("api/auth/sign-out", body: [:])
    }

    func terminalRequest(hostID: String) throws -> URLRequest {
        guard var url = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { throw APIError.invalidServer }
        url.scheme = "wss"
        url.path = "/terminal/ws"
        url.queryItems = [URLQueryItem(name: "hostId", value: hostID)]
        guard let endpoint = url.url else { throw APIError.invalidServer }
        var request = URLRequest(url: endpoint)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return request
    }

    static func exchange(origin: URL, code: String, state: String, verifier: String) async throws -> String {
        let api = PDMuxAPI(origin: origin, token: "")
        let (_, response) = try await api.request("api/auth/mobile/token", body: [
            "client_id": "pdmux-ios", "code": code, "state": state, "code_verifier": verifier,
        ])
        guard let token = response.value(forHTTPHeaderField: "set-auth-token"), !token.isEmpty else {
            throw APIError.authorizationFailed
        }
        return token
    }

    private func get<T: Decodable>(_ path: String) async throws -> T {
        let (data, _) = try await request(path)
        return try JSONDecoder().decode(T.self, from: data)
    }

    private func request(_ path: String, body: [String: Any]? = nil) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: origin.appending(path: path), cachePolicy: .reloadIgnoringLocalCacheData)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !token.isEmpty { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await Self.session.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        guard (200..<300).contains(response.statusCode) else { throw APIError.status(response.statusCode) }
        return (data, response)
    }
}

@MainActor
final class BrowserSignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
    private static let scheme = "dev.podosoft.pdmux.ios"
    private let window: ASPresentationAnchor
    private var session: ASWebAuthenticationSession?

    init(window: ASPresentationAnchor) { self.window = window }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor { window }

    func signIn(origin: URL) async throws -> String {
        let verifier = try random()
        let state = try random()
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URL
        var url = URLComponents(url: origin.appending(path: "mobile/connect"), resolvingAgainstBaseURL: false)
        url?.queryItems = [
            URLQueryItem(name: "client_id", value: "pdmux-ios"),
            URLQueryItem(name: "state", value: state),
            URLQueryItem(name: "code_challenge", value: challenge),
        ]
        guard let endpoint = url?.url else { throw APIError.invalidServer }
        let callback: URL = try await withCheckedThrowingContinuation { continuation in
            let flow = ASWebAuthenticationSession(url: endpoint, callback: .customScheme(Self.scheme)) { url, error in
                if let url { continuation.resume(returning: url) }
                else { continuation.resume(throwing: error ?? APIError.authorizationFailed) }
            }
            flow.presentationContextProvider = self
            session = flow
            if !flow.start() { continuation.resume(throwing: APIError.authorizationFailed) }
        }
        session = nil
        guard let result = URLComponents(url: callback, resolvingAgainstBaseURL: false),
              result.scheme == Self.scheme, result.host == "auth", result.path == "/callback",
              let values = result.queryItems,
              values.filter({ $0.name == "state" }).map(\.value) == [state],
              values.filter({ $0.name == "code" }).count == 1,
              let code = values.first(where: { $0.name == "code" })?.value else {
            throw APIError.authorizationFailed
        }
        return try await PDMuxAPI.exchange(origin: origin, code: code, state: state, verifier: verifier)
    }

    private func random() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        guard status == errSecSuccess else { throw APIError.keychain(status) }
        return Data(bytes).base64URL
    }
}

enum CredentialStore {
    private static let base: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "dev.podosoft.pdmux.ios",
    ]

    static func load(origin: URL) throws -> String? {
        var request = query(origin)
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw APIError.keychain(status) }
        return (item as? Data).flatMap { String(data: $0, encoding: .utf8) }
    }

    static func save(_ token: String, origin: URL) throws {
        let request = query(origin)
        let attributes = [kSecValueData as String: Data(token.utf8)]
        var status = SecItemUpdate(request as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            let item = request.merging(attributes) { current, _ in current }
                .merging([kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]) { current, _ in current }
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw APIError.keychain(status) }
    }

    static func remove(origin: URL) throws {
        let status = SecItemDelete(query(origin) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw APIError.keychain(status) }
    }

    private static func query(_ origin: URL) -> [String: Any] {
        base.merging([kSecAttrAccount as String: origin.absoluteString]) { current, _ in current }
    }
}

private extension Data {
    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
