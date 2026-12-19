import CryptoKit
import Foundation
import Testing
import UIKit
@testable import PDMux

/// Text with several lines, two Hangul syllables, and an emoji of more than one scalar.
private let sample = "\u{D55C}\u{AE00}\t👩‍💻\nsecond line\r\n<b>&amp;</b>"

@MainActor
@Suite(.serialized)
struct TerminalClipboardTests {
    private final class Clock {
        var time = ContinuousClock.now
    }

    private let board = UIPasteboard.withUniqueName()
    private let clock = Clock()
    private let session = TerminalSession()

    init() {
        session.clipboard = TerminalClipboard(pasteboard: board, now: { [clock] in clock.time })
    }

    /// The clipboard's text. Of a long one only the length: a failed check prints what it compared.
    private var copied: String? {
        board.string.map { $0.utf16.count > 200 ? "\($0.utf16.count) units" : $0 }
    }

    /// Opens a terminal that accepts input without a server.
    private func open(_ kind: TerminalKind, named name: String = "work") {
        session.open(TerminalTarget(hostID: "host", name: name, kind: kind, intent: "attach"), api: nil)
    }

    /// The frame as the server sends it.
    private func frame(_ type: String, _ fields: [String: Any], termID: String? = nil) throws -> URLSessionWebSocketTask.Message {
        let value = fields.merging(["type": type, "termId": termID ?? session.termID]) { current, _ in current }
        return .string(String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self))
    }

    private func receiveCopy(_ text: String, termID: String? = nil) throws {
        _ = session.receive(try frame("clipboard", ["text": text], termID: termID))
    }

    /// What the terminal sends by itself, and what it copies, arrive on later turns of the main queue.
    private func settle() async {
        for _ in 0..<3 {
            await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }
        }
    }

    // MARK: A server's terminal

    @Test("[TC-PDTERM-271] a copy from the server reaches the clipboard of the terminal a person just used")
    func copyFromServer() throws {
        open(.native)
        try receiveCopy("nobody used this terminal")
        #expect(copied == nil)

        session.surface.send(txt: "y")
        try receiveCopy(sample)
        #expect(copied == sample)

        clock.time += .seconds(10)
        try receiveCopy("ten seconds later")
        #expect(copied == "ten seconds later")

        clock.time += .milliseconds(1)
        try receiveCopy("too late")
        #expect(copied == "ten seconds later")
    }

    @Test("[TC-PDTERM-271] a copy for another terminal, an empty one, and one that is too long change nothing")
    func refusedCopies() throws {
        open(.native)
        session.surface.send(txt: "y")
        try receiveCopy("kept")

        try receiveCopy("another pane", termID: "other")
        try receiveCopy("")
        _ = session.receive(try frame("clipboard", [:]))
        // The contract counts UTF-16 units: an emoji outside the basic plane is two.
        let longest = String(repeating: "😀", count: 131_072)
        try receiveCopy(longest + "x")
        #expect(copied == "kept")
        try receiveCopy(longest)
        #expect(copied == "262144 units")
        let isWhole = board.string == longest
        #expect(isWhole)
    }

    @Test("[TC-PDTERM-271] using one terminal says nothing about the next one")
    func nextTerminal() throws {
        open(.native)
        let old = session.surface
        old.send(txt: "y")
        open(.native, named: "another")
        try receiveCopy("from the new terminal")
        old.send(txt: "y")
        try receiveCopy("after a late key of the old one")
        #expect(copied == nil)

        session.surface.send(txt: "y")
        session.close()
        try receiveCopy("closed")
        #expect(copied == nil)
    }

    @Test("[TC-PDTERM-274] OSC 52 left in the output of a server's terminal does not change the clipboard", arguments: [
        TerminalKind.native, .tmux, .shell,
    ])
    func sequenceInOutput(kind: TerminalKind) async throws {
        open(kind)
        session.surface.send(txt: "y")
        _ = session.receive(try frame("output", ["data": "\u{1b}]52;c;\(Data("x".utf8).base64EncodedString())\u{7}", "dropped": 0]))
        await settle()
        #expect(copied == nil)
    }

    // MARK: A person's input

    @Test("[TC-PDTERM-272] what a terminal answers by itself is not a person's input")
    func ownAnswers() async throws {
        open(.tmux)
        var answers: [String] = []
        let submit = session.surface.answered
        session.surface.answered = { bytes in
            answers.append(String(decoding: bytes, as: UTF8.self))
            submit?(bytes)
        }
        // Device attributes, the cursor, a mode, the text size, a colour, a setting, and a picture.
        let queries = ["\u{1b}[c", "\u{1b}[>c", "\u{1b}[6n", "\u{1b}[?2026$p", "\u{1b}[18t", "\u{1b}]10;?\u{7}",
                       "\u{1b}P$qm\u{1b}\\", "\u{1b}_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\u{1b}\\"]
        _ = session.receive(try frame("output", ["data": queries.joined(), "dropped": 0]))
        await settle()
        #expect(answers.count >= 6, "the terminal answered \(answers.debugDescription)")

        try receiveCopy("the host made the terminal talk")
        #expect(copied == nil)

        // A program that follows the mouse gets a tap as a press and a release of its button.
        session.surface.frame = CGRect(x: 0, y: 0, width: 400, height: 600)
        _ = session.receive(try frame("output", ["data": "\u{1b}[?1000h\u{1b}[?1006h", "dropped": 0]))
        answers = []
        #expect(session.surface.forwardTap(at: CGPoint(x: 20, y: 20)))
        await settle()
        #expect(answers.count == 2)
        try receiveCopy("a person tapped")
        #expect(copied == "a person tapped")
    }

    @Test("[TC-PDTERM-272] a paste is a person's input")
    func paste() async throws {
        open(.tmux)
        session.surface.paste(nil)
        try receiveCopy("after a paste")
        #expect(copied == "after a paste")
    }

    @Test("[TC-PDTERM-272] only a mouse button a person holds counts among the mouse reports", arguments: [
        ("\u{1b}[<0;3;4M", true), ("\u{1b}[<0;3;4m", true), ("\u{1b}[<2;3;4M", true), ("\u{1b}[<32;3;4M", true),
        ("\u{1b}[<20;3;4M", true), ("\u{1b}[<64;3;4M", false), ("\u{1b}[<65;3;4M", false), ("\u{1b}[<35;3;4M", false),
        ("\u{1b}[<39;3;4M", false), ("\u{1b}[M !!", true), ("\u{1b}[M#!!", true), ("\u{1b}[M`!!", false),
        ("\u{1b}[MC!!", false), ("\u{1b}[32;3;4M", true), ("\u{1b}[96;3;4M", false), ("\u{1b}[67;3;4M", false),
        ("\u{1b}[I", false), ("\u{1b}[O", false), ("\u{1b}[?62;22c", false), ("\u{1b}[4;3R", false),
        ("\u{1b}[8;24;80t", false), ("\u{1b}[<0;3M", false), ("\u{1b}[M", false), ("M", false), ("", false),
    ])
    func mouseReports(report: String, isPerson: Bool) {
        #expect(TerminalClipboard.isButton(Array(report.utf8)) == isPerson)
    }

    // MARK: A direct SSH terminal

    @Test("[TC-PDTERM-273] a copy of a direct SSH host is text, whole, and without control characters")
    func bytesOfDirectHost() {
        let clipboard = TerminalClipboard(pasteboard: board, now: { [clock] in clock.time })
        clipboard.copy(Data("nobody used it".utf8))
        #expect(copied == nil)

        clipboard.used()
        clipboard.copy(Data("a\u{1b}[201~b\tc\r\nd\u{0}\u{7f}\u{9b}e".utf8))
        #expect(copied == "a[201~b\tc\r\nde")

        clipboard.copy(Data())
        clipboard.copy(Data([0x1b, 0x07]))
        clipboard.copy(Data([0xff, 0xfe, 0x41]))
        clipboard.copy(Data(repeating: 0x78, count: 262_145))
        #expect(copied == "a[201~b\tc\r\nde")

        clipboard.copy(Data(repeating: 0x78, count: 262_144))
        #expect(copied == "262144 units")
    }

    @Test("[TC-PDTERM-273] a request to read the clipboard is not answered")
    func readRequest() async throws {
        open(.tmux)
        session.surface.send(txt: "y")
        try receiveCopy("private")
        var answers: [[UInt8]] = []
        session.surface.answered = { answers.append($0) }
        _ = session.receive(try frame("output", ["data": "\u{1b}]52;c;?\u{7}\u{1b}]52;;?\u{1b}\\\u{1b}[c", "dropped": 0]))
        await settle()
        // The device attributes asked for last are the only answer.
        #expect(answers.count == 1)
        #expect(answers.first?.starts(with: Array("\u{1b}[?".utf8)) == true)
        // SwiftTerm asks its delegate first, and would send what that returns as a person's input.
        #expect(session.clipboardRead(source: session.surface) == nil)
    }

    /// A real `sshd` and a real shell: `.github/workflows/ios.yml` starts one and says where it is.
    private nonisolated static let server = ProcessInfo.processInfo.environment["PDMUX_TEST_SSH"]

    @Test("[TC-PDTERM-273] a program on a direct SSH host copies while a person uses the terminal, and not after",
          .enabled(if: server != nil), .timeLimit(.minutes(2)))
    func programOnDirectHost() async throws {
        let parts = try #require(Self.server).split(separator: ";").map(String.init)
        let endpoint = try #require(SSHEndpoint(host: "127.0.0.1", port: parts[0], user: parts[1]))
        let key = Curve25519.Signing.PrivateKey()
        try authorized(key).write(toFile: parts[2], atomically: true, encoding: .utf8)
        UserDefaults.standard.removeObject(forKey: endpoint.trustKey)
        defer {
            session.close()
            UserDefaults.standard.removeObject(forKey: endpoint.trustKey)
        }

        session.openSSH(endpoint: endpoint, authentication: .ed25519(key))
        try await until("the host key is shown") { session.sshFailure != nil }
        guard case .newHostKey(let fingerprint) = session.sshFailure else {
            Issue.record("expected a new host key, got \(String(describing: session.sshFailure))")
            return
        }
        UserDefaults.standard.set(fingerprint, forKey: endpoint.trustKey)
        session.openSSH(endpoint: endpoint, authentication: .ed25519(key))
        try await until("the shell is ready") { session.status == .ready }

        session.surface.send(txt: copyCommand(sample) + "\r")
        try await until("the copy arrives") { board.string == sample }

        // What the terminal answers still reaches the program that asked.
        session.surface.send(txt: "bash -c 'stty raw -echo; printf \"\\033[c\"; IFS= read -rs -d c -t 9 reply; stty sane; echo \"got ${#reply} of it\"'\r")
        try await until("the program reads the answer") {
            screen.range(of: "got [1-9][0-9]* of it", options: .regularExpression) != nil
        }

        // The program copies two seconds after the person's last key, when eleven have passed here.
        session.surface.send(txt: "sleep 2; \(copyCommand("nobody is here")); echo fin''ished\r")
        clock.time += .seconds(11)
        try await until("the second program ends") {
            screen.contains("finished")
        }
        await settle()
        #expect(copied == sample)

        // The connection ends right behind this copy.
        session.surface.send(txt: "\(copyCommand("last words")); exit\r")
        try await until("the shell ends") { session.status == .ended }
        await settle()
        #expect(copied == "last words")
    }

    private var screen: String { String(decoding: session.surface.getBufferAsData(), as: UTF8.self) }

    private func copyCommand(_ text: String) -> String {
        "printf '\\033]52;c;%s\\007' \(Data(text.utf8).base64EncodedString())"
    }

    /// The line of `authorized_keys` for a key.
    private func authorized(_ key: Curve25519.Signing.PrivateKey) -> String {
        func field(_ bytes: Data) -> Data {
            withUnsafeBytes(of: UInt32(bytes.count).bigEndian) { Data($0) } + bytes
        }
        let blob = field(Data("ssh-ed25519".utf8)) + field(key.publicKey.rawRepresentation)
        return "ssh-ed25519 \(blob.base64EncodedString())\n"
    }

    private func until(_ what: String, _ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(30)
        while !condition() {
            try #require(ContinuousClock.now < deadline, "timed out before \(what); status \(session.status), \(String(describing: session.sshFailure))")
            try await Task.sleep(for: .milliseconds(50))
        }
    }
}
