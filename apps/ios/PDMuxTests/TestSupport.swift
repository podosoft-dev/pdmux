import CryptoKit
import Darwin
import Foundation
import Synchronization
import Testing
@testable import PDMux

/// What the terminal sends by itself, and what it copies, arrive on later turns of the main queue.
@MainActor
func settle() async {
    for _ in 0..<3 {
        await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
    }
}

@MainActor
func until(_ session: TerminalSession, _ what: String, _ condition: () -> Bool) async throws {
    let deadline = ContinuousClock.now + .seconds(30)
    while !condition() {
        try #require(ContinuousClock.now < deadline, "timed out before \(what); status \(session.status), \(String(describing: session.sshFailure))")
        try await Task.sleep(for: .milliseconds(50))
    }
}

/// A real `sshd` that takes only public keys, and a real shell: `.github/workflows/ios.yml` starts one
/// and says where it is.
enum SSHTestServer {
    /// The port, the user, and the path of the user's `authorized_keys`.
    private static let parts = ProcessInfo.processInfo.environment["PDMUX_TEST_SSH"]?
        .split(separator: ";").map(String.init)

    static var isRunning: Bool { parts != nil }

    static func endpoint(_ host: String) throws -> SSHEndpoint {
        let parts = try #require(Self.parts)
        return try #require(SSHEndpoint(host: host, port: parts[0], user: parts[1]))
    }

    /// Adds a line to the file: another test may be using a key of its own.
    static func admit(_ key: Curve25519.Signing.PrivateKey) throws {
        func field(_ bytes: Data) -> Data {
            withUnsafeBytes(of: UInt32(bytes.count).bigEndian) { Data($0) } + bytes
        }
        let blob = field(Data("ssh-ed25519".utf8)) + field(key.publicKey.rawRepresentation)
        let parts = try #require(Self.parts)
        let file = try FileHandle(forWritingTo: URL(filePath: parts[2]))
        defer { try? file.close() }
        _ = try file.seekToEnd()
        try file.write(contentsOf: Data("ssh-ed25519 \(blob.base64EncodedString())\n".utf8))
    }
}

/// A port of this device with something behind it that is not an SSH server.
final class FalseHost: @unchecked Sendable {
    enum Manner: Equatable, Sendable {
        /// Has the port and does not listen. macOS then drops what arrives, and refuses nothing.
        case deaf
        /// Takes a connection and says nothing.
        case silent
        /// Hangs up after the app's first words.
        case closes
        /// The same, without a proper end.
        case resets
        /// Answers them with a text, and hangs up.
        case says(String)
    }

    let port: Int
    private let listener: Int32
    private var source: DispatchSourceRead?
    private let visits = Mutex(0)

    var wasVisited: Bool { visits.withLock { $0 > 0 } }

    init(_ manner: Manner) throws {
        let listener = socket(AF_INET, SOCK_STREAM, 0)
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let isReady = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { name in
                var size = socklen_t(MemoryLayout<sockaddr_in>.size)
                return Darwin.bind(listener, name, size) == 0
                    && (manner == .deaf || Darwin.listen(listener, 8) == 0)
                    && Darwin.getsockname(listener, name, &size) == 0
            }
        }
        try #require(isReady)
        self.listener = listener
        port = Int(UInt16(bigEndian: address.sin_port))
        guard manner != .deaf else { return }

        let source = DispatchSource.makeReadSource(fileDescriptor: listener, queue: DispatchQueue(label: "false-host"))
        source.setEventHandler { [weak self] in
            let visitor = Darwin.accept(listener, nil, nil)
            guard visitor >= 0 else { return }
            self?.visits.withLock { $0 += 1 }
            // A silent host holds on to its visitors until the tests end.
            if manner != .silent { Self.receive(visitor, manner) }
        }
        source.setCancelHandler { _ = Darwin.close(listener) }
        source.resume()
        self.source = source
    }

    func stop() {
        if let source { source.cancel() } else { _ = Darwin.close(listener) }
    }

    private static func receive(_ visitor: Int32, _ manner: Manner) {
        var words = [UInt8](repeating: 0, count: 256)
        _ = Darwin.recv(visitor, &words, words.count, 0)
        if case .says(let text) = manner {
            let answer = Array(text.utf8)
            _ = Darwin.send(visitor, answer, answer.count, 0)
        }
        if manner == .resets {
            var atOnce = linger(l_onoff: 1, l_linger: 0)
            _ = setsockopt(visitor, SOL_SOCKET, SO_LINGER, &atOnce, socklen_t(MemoryLayout<linger>.size))
        }
        _ = Darwin.close(visitor)
    }
}
