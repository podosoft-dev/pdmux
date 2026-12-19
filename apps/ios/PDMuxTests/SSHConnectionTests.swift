import CryptoKit
import Foundation
import Testing
@testable import PDMux

/// What an error of some library says, which no person should read.
private struct UnknownError: Error {
    let text = "words of the host"
}

@MainActor
@Suite(.serialized)
struct SSHConnectionTests {
    private static let password = "open-sesame-0451"
    private static let user = "somebody"
    /// Nothing on a Mac listens on this port.
    private static let closedPort = 1
    private let session = TerminalSession()

    private func endpoint(_ port: Int, at host: String = "127.0.0.1") throws -> SSHEndpoint {
        try #require(SSHEndpoint(host: host, port: String(port), user: Self.user))
    }

    /// Connects until the app has a shell or has given up, and returns why it gave up.
    private func attempt(
        _ endpoint: SSHEndpoint, with authentication: SSHAuthentication = .password(SSHConnectionTests.password)
    ) async throws -> SSHFailure? {
        session.openSSH(endpoint: endpoint, authentication: authentication)
        try await until(session, "the attempt ends") { session.status != .connecting }
        #expect(session.status == (session.sshFailure == nil ? .ready : .unavailable))
        return session.sshFailure
    }

    /// Learns the key of a host that was never seen, as a person does on the first connection.
    private func fingerprint(of endpoint: SSHEndpoint) async throws -> String {
        UserDefaults.standard.removeObject(forKey: endpoint.trustKey)
        let failure = try await attempt(endpoint)
        guard case .newHostKey(let fingerprint) = failure else {
            Issue.record("expected a new host key, got \(String(describing: failure))")
            return ""
        }
        #expect(fingerprint.hasPrefix("SHA256:"))
        return fingerprint
    }

    // MARK: Kinds

    @Test("[TC-PDTERM-275] a port where nothing listens and a name nobody has give their own reasons",
          .timeLimit(.minutes(2)))
    func nobodyThere() async throws {
        let refused = try await attempt(endpoint(Self.closedPort))
        #expect(refused == .refused)

        let unknown = try await attempt(endpoint(22, at: "no-such-host.invalid"))
        #expect(unknown == .unknownHost)
    }

    @Test("[TC-PDTERM-275] a real host refuses a key it does not know, and a password where it takes only keys",
          .enabled(if: SSHTestServer.isRunning), .timeLimit(.minutes(2)))
    func rejectedSignIn() async throws {
        let endpoint = try SSHTestServer.endpoint("localhost")
        defer { UserDefaults.standard.removeObject(forKey: endpoint.trustKey) }
        let fingerprint = try await self.fingerprint(of: endpoint)
        UserDefaults.standard.set(fingerprint, forKey: endpoint.trustKey)

        // From 9.8 on, OpenSSH turns an address away once its penalties add up to 15 seconds: five for
        // each sign-in that fails, one for each connection that stops before it. A third would be too many.
        let key = try await attempt(endpoint, with: .ed25519(Curve25519.Signing.PrivateKey()))
        #expect(key == .signInRejected)
        let password = try await attempt(endpoint)
        #expect(password == .signInMethodRejected)
    }

    @Test("[TC-PDTERM-275] a host that does not take the connection, or says nothing on it, has run out of time",
          .timeLimit(.minutes(2)), arguments: zip([FalseHost.Manner.deaf, .silent], [SSHStep.connecting, .hostKey]))
    func silentHost(manner: FalseHost.Manner, step: SSHStep) async throws {
        let host = try FalseHost(manner)
        defer { host.stop() }
        let failure = try await attempt(endpoint(host.port))
        #expect(failure == .timedOut(step))
    }

    @Test("[TC-PDTERM-275] each reason and each step has a sentence of its own", arguments: ["en", "ko"])
    func sentences(language: String) throws {
        let path = try #require(Bundle.main.path(forResource: language, ofType: "lproj"))
        let strings = try #require(Bundle(path: path))
        let failures: [SSHFailure] = [
            .newHostKey("a"), .hostKeyChanged(expected: "a", presented: "b"), .unknownHost, .refused,
            .timedOut(.hostKey), .closed(.hostKey), .signInRejected, .signInMethodRejected, .shellRejected,
            .overloaded, .failed(.hostKey),
        ]
        let keys = failures.map(\.message) + SSHStep.allCases.map(\.message)
        let sentences = keys.map { strings.localizedString(forKey: $0, value: nil, table: nil) }
        #expect(Set(sentences).count == keys.count)
        #expect(Set(sentences).isDisjoint(with: keys))
    }

    // MARK: Steps

    @Test("[TC-PDTERM-276] a host that hangs up before its key did so while the key was checked",
          .timeLimit(.minutes(2)), arguments: [FalseHost.Manner.closes, .resets])
    func hangsUp(manner: FalseHost.Manner) async throws {
        let host = try FalseHost(manner)
        defer { host.stop() }
        let failure = try await attempt(endpoint(host.port))
        #expect(failure == .closed(.hostKey))
    }

    @Test("[TC-PDTERM-276] an error without a kind says the step, and nothing of the host or the password",
          .timeLimit(.minutes(2)))
    func wordsOfTheHost() async throws {
        let host = try FalseHost(.says("SSH-1.5-\(UnknownError().text)\r\n"))
        defer { host.stop() }
        let outcome = try await attempt(endpoint(host.port))
        let failure = try #require(outcome)
        #expect(failure == .failed(.hostKey))
        let shown = [failure.message, failure.step?.message ?? "", String(describing: failure)].joined(separator: " ")
        for secret in [UnknownError().text, Self.password, Self.user] {
            #expect(!shown.contains(secret))
        }
    }

    @Test("[TC-PDTERM-276] an error without a kind is told by its step", arguments: SSHStep.allCases)
    func unknownError(step: SSHStep) {
        let (_, events) = AsyncStream<SSHEvent>.makeStream()
        let report = SSHReport(events: events)
        report.reach(step)
        // A host may have its key checked again later, which is no step back.
        report.reach(.connecting)
        report.stop(UnknownError())
        #expect(report.failure == .failed(step))
        #expect(report.failure?.step == step)
    }

    @Test("[TC-PDTERM-276] the first reason stays when the output is full and when the connection closes after it")
    func firstReason() async {
        let (stream, events) = AsyncStream<SSHEvent>.makeStream(bufferingPolicy: .bufferingOldest(2))
        let report = SSHReport(events: events)
        report.ready()
        let kept = report.output(Data("kept".utf8))
        let dropped = report.output(Data("dropped".utf8))
        #expect(kept && !dropped)
        report.stop(UnknownError())
        #expect(report.failure == .overloaded)
        var count = 0
        for await _ in stream { count += 1 }
        #expect(count == 2)
    }

    // MARK: No failure

    @Test("[TC-PDTERM-277] a connection that a person cancels is no failure, and does not touch the next one",
          .timeLimit(.minutes(2)))
    func cancelled() async throws {
        let silent = try FalseHost(.silent)
        defer { silent.stop() }
        session.openSSH(endpoint: try endpoint(silent.port), authentication: .password(Self.password))
        try await until(session, "the host is reached") { silent.wasVisited }
        session.close()
        try await Task.sleep(for: .milliseconds(500))
        #expect(session.status == .idle)
        #expect(session.sshFailure == nil)

        // The app went to the background while it connected.
        session.openSSH(endpoint: try endpoint(silent.port), authentication: .password(Self.password))
        session.pause()
        try await Task.sleep(for: .milliseconds(500))
        #expect(session.status == .ended)
        #expect(session.sshFailure == nil)

        let next = try await attempt(endpoint(Self.closedPort))
        #expect(next == .refused)
    }

    @Test("[TC-PDTERM-277] what ends a shell that was ready is no failure")
    func endOfShell() async {
        let (stream, events) = AsyncStream<SSHEvent>.makeStream()
        let report = SSHReport(events: events)
        report.ready()
        // The time for connecting runs out as the shell gets ready.
        report.stop(SSHDeadline())
        _ = report.output(Data("still here".utf8))
        report.stop(UnknownError())
        #expect(report.failure == nil)
        var count = 0
        for await _ in stream { count += 1 }
        #expect(count == 2)
    }

    @Test("[TC-PDTERM-277] a real host: a new and a changed key are asked about, and leaving the shell is no failure",
          .enabled(if: SSHTestServer.isRunning), .timeLimit(.minutes(2)))
    func keysAndNormalEnd() async throws {
        let endpoint = try SSHTestServer.endpoint("localhost")
        defer {
            session.close()
            UserDefaults.standard.removeObject(forKey: endpoint.trustKey)
        }
        let fingerprint = try await self.fingerprint(of: endpoint)

        UserDefaults.standard.set("SHA256:another", forKey: endpoint.trustKey)
        let changed = try await attempt(endpoint)
        #expect(changed == .hostKeyChanged(expected: "SHA256:another", presented: fingerprint))

        UserDefaults.standard.set(fingerprint, forKey: endpoint.trustKey)
        let key = Curve25519.Signing.PrivateKey()
        try SSHTestServer.admit(key)
        let failure = try await attempt(endpoint, with: .ed25519(key))
        #expect(failure == nil)
        session.surface.send(txt: "exit\r")
        try await until(session, "the shell ends") { session.status != .ready }
        #expect(session.status == .ended)
        #expect(session.sshFailure == nil)
    }
}
