import Foundation
import Testing
import UIKit
@testable import PDMux

/// What a terminal of a server sends there. The server takes the connection and says nothing; the test
/// hands the frames it would send to the session.
@MainActor
@Suite(.serialized)
struct TerminalAnswersTests {
    /// Device attributes, the status, the cursor, a mode, the text size, a colour, a setting, and a picture.
    private static let queries = [
        "\u{1b}[c", "\u{1b}[>c", "\u{1b}[5n", "\u{1b}[6n", "\u{1b}[?2026$p", "\u{1b}[18t", "\u{1b}]10;?\u{7}",
        "\u{1b}P$qm\u{1b}\\", "\u{1b}_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\u{1b}\\",
    ].joined()
    private let session = TerminalSession()

    private func receive(_ type: String, _ fields: [String: Any]) throws {
        let value = fields.merging(["type": type, "termId": session.termID]) { current, _ in current }
        let frame = String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self)
        #expect(session.receive(.string(frame)) == type)
    }

    /// Attaches a terminal, lets `body` use it, and returns what was typed into its program.
    private func inputs(
        _ kind: TerminalKind, readyAs backend: String? = nil, _ body: () async throws -> Void
    ) async throws -> [String] {
        let host = try FalseHost(.silent)
        defer {
            session.close()
            host.stop()
        }
        let origin = try #require(URL(string: "https://127.0.0.1:\(host.port)"))
        session.open(
            TerminalTarget(hostID: "host", name: "work", kind: kind, intent: "attach"),
            api: PDMuxAPI(origin: origin, token: "token")
        )
        try await until(session, "the app connects") { session.status == .connecting }
        let (frames, sender) = AsyncStream<String>.makeStream()
        session.output = sender
        session.surface.frame = CGRect(x: 0, y: 0, width: 400, height: 600)
        try receive("ready", backend.map { ["backend": $0] } ?? [:])
        try await body()
        await settle()
        sender.finish()

        var inputs: [String] = []
        for await frame in frames {
            let fields = try JSONSerialization.jsonObject(with: Data(frame.utf8)) as? [String: Any]
            if fields?["type"] as? String == "input" { inputs.append(fields?["data"] as? String ?? "") }
        }
        return inputs
    }

    @Test("[TC-PDTERM-278] a terminal of a native session answers no query in its output", arguments: [
        // The second is a tmux session that the host has opened again as a native one.
        TerminalKind.native, .tmux,
    ])
    func nativeSession(kind: TerminalKind) async throws {
        let inputs = try await self.inputs(kind, readyAs: "native") {
            try receive("screen", ["data": Self.queries, "sequence": 0])
            await settle()
            try receive("output", ["data": Self.queries, "dropped": 0])
        }
        #expect(inputs == [])
    }

    @Test("[TC-PDTERM-279] keys, a paste, the mouse, and the focus reach the program of a native session")
    func personInNativeSession() async throws {
        let inputs = try await self.inputs(.native, readyAs: "native") {
            // A program that asks to follow the focus hears at once where it is.
            let modes = "\u{1b}[?1004h\u{1b}[?1000h\u{1b}[?1006h"
            try receive("screen", ["data": Self.queries + modes + Self.queries, "sequence": 0])
            await settle()
            session.surface.send(txt: "y")
            await settle()
            session.surface.pasteText("two words")
            await settle()
            #expect(session.surface.forwardTap(at: CGPoint(x: 20, y: 20)))
        }
        #expect(inputs.count == 5)
        #expect(inputs.prefix(3) == ["\u{1b}[I", "y", "two words"])
        #expect(inputs.dropFirst(3).allSatisfy { $0.hasPrefix("\u{1b}[<0;") }, "\(inputs.debugDescription)")
    }

    @Test("[TC-PDTERM-279] a terminal of tmux and of a plain shell answers the queries in its output", arguments: [
        TerminalKind.tmux, .shell,
    ])
    func otherSessions(kind: TerminalKind) async throws {
        let inputs = try await self.inputs(kind, readyAs: kind.backend) {
            try receive("output", ["data": Self.queries, "dropped": 0])
        }
        #expect(inputs.count >= 7, "the terminal answered \(inputs.debugDescription)")
        // The cursor is where it starts.
        #expect(inputs.contains("\u{1b}[1;1R"))
    }
}
