import Foundation
import Testing
import UIKit
@testable import PDMux

/// Clicks for a program that asked for the mouse without SGR: from column 96 on their bytes are no text.
@MainActor
@Suite(.serialized)
struct TerminalMouseTests {
    private let session = TerminalSession()

    /// The frames that clicks at these columns of row 5 send, in a terminal whose `ready` holds `fields`.
    private func clicks(at columns: [Int], ready fields: [String: Any]) async throws -> [[String: Any]] {
        defer { session.close() }
        // Nothing listens there. The app waits most of a second before it connects again, and the
        // frames of that time are this test's.
        let origin = try #require(URL(string: "https://127.0.0.1:1"))
        session.open(
            TerminalTarget(hostID: "host", name: "work", kind: .native, intent: "attach"),
            api: PDMuxAPI(origin: origin, token: "token")
        )
        let deadline = ContinuousClock.now + .seconds(30)
        while session.status != .reconnecting {
            try #require(ContinuousClock.now < deadline, "the app did not notice that nothing listens")
            try await Task.sleep(for: .milliseconds(10))
        }
        let (frames, sender) = AsyncStream<String>.makeStream()
        session.output = sender
        let ready = fields.merging(["type": "ready", "termId": session.termID]) { current, _ in current }
        let message = String(decoding: try JSONSerialization.data(withJSONObject: ready), as: UTF8.self)
        #expect(session.receive(.string(message)) == "ready")

        for column in columns {
            session.surface.sendMouseEvent(button: 0, release: false, col: column - 1, row: 4)
        }
        sender.finish()

        var sent: [[String: Any]] = []
        for await frame in frames {
            sent.append(try #require(try JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any]))
        }
        return sent
    }

    @Test("[TC-PDTERM-281] clicks up to the last column go to the server as numbers")
    func clicksAsNumbers() async throws {
        let sent = try await clicks(at: [1, 95, 96, 223], ready: ["mouse": true])
        #expect(sent.map { $0["type"] as? String } == ["mouse", "mouse", "mouse", "mouse"])
        #expect(sent.map { $0["x"] as? Int } == [1, 95, 96, 223])
        #expect(sent.allSatisfy { $0["y"] as? Int == 5 && $0["button"] as? Int == 0 && $0["data"] == nil })
    }

    @Test("[TC-PDTERM-282] a server that does not take them is sent no other characters")
    func clicksForOlderServer() async throws {
        let sent = try await clicks(at: [95, 96, 223], ready: [:])
        #expect(sent.map { $0["type"] as? String } == ["input"])
        #expect(sent.first?["data"] as? String == "\u{1b}[M \u{7f}%")
    }
}
