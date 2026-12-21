import SwiftTerm
import SwiftUI

enum TerminalKind: Hashable {
    case native, tmux, shell

    var backend: String? {
        switch self {
        case .native: "native"
        case .tmux: "tmux"
        case .shell: nil
        }
    }

    var title: LocalizedStringKey {
        switch self {
        case .native: "terminal.kind.native"
        case .tmux: "terminal.kind.tmux"
        case .shell: "terminal.kind.shell"
        }
    }

    var description: LocalizedStringKey {
        switch self {
        case .native: "terminal.kind.nativeHint"
        case .tmux: "terminal.kind.tmuxHint"
        case .shell: "terminal.kind.shellHint"
        }
    }
}

struct TerminalTarget: Equatable {
    let hostID: String
    var name: String?
    var kind: TerminalKind
    var sessionId: String?
    var tmuxId: String?
    var intent: String
}

@MainActor
@Observable
final class TerminalSession: NSObject, TerminalViewDelegate {
    enum Status {
        case idle, connecting, reconnecting, ready, unavailable, ended, restored
    }

    private(set) var target: TerminalTarget?
    private(set) var status: Status = .idle
    private(set) var instance = UUID()
    private(set) var keyboardFocused = false
    private(set) var sshFailure: SSHFailure?
    @ObservationIgnored private var runner: Task<Void, Never>?
    @ObservationIgnored private var runID = UUID()
    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    // Not private, so that a test can read what goes to the server.
    @ObservationIgnored var output: AsyncStream<String>.Continuation?
    @ObservationIgnored private var cols = 80
    @ObservationIgnored private var rows = 24
    @ObservationIgnored private var sequence: Int?
    @ObservationIgnored private var isDemo = false
    #if DEBUG
    @ObservationIgnored private var demoLine = ""
    #endif
    @ObservationIgnored private var missedInput = false
    // The relay limits client pane IDs to 32 characters.
    @ObservationIgnored let termID = UUID().uuidString.replacingOccurrences(of: "-", with: "")
    @ObservationIgnored private var api: PDMuxAPI?
    @ObservationIgnored private var ssh: SSHConnection?
    @ObservationIgnored var clipboard = TerminalClipboard()
    // Outlives `ssh`: the last copy of a host can arrive after its connection ended.
    @ObservationIgnored private var isDirect = false
    /// Whether the server takes `mouse` frames for this terminal, by its last `ready`.
    @ObservationIgnored private var takesMouse = false
    @ObservationIgnored private let network: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        return URLSession(configuration: config, delegate: SameOriginSession(), delegateQueue: nil)
    }()

    @ObservationIgnored lazy var surface: PDMuxTerminalView = makeSurface()

    private func makeSurface() -> PDMuxTerminalView {
        let view = PDMuxTerminalView(frame: .zero, font: .monospacedSystemFont(ofSize: 14, weight: .regular))
        view.terminalDelegate = self
        view.applyPalette()
        view.registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: PDMuxTerminalView, _) in
            view.applyPalette()
        }
        view.inputAccessoryView = nil
        view.focusChanged = { [weak self, weak view] focused in
            Task { @MainActor in
                guard let self, let view, self.surface === view else { return }
                self.keyboardFocused = focused
            }
        }
        view.answered = { [weak self, weak view] bytes in
            guard let self, let view else { return }
            self.submit(bytes[...], from: view, isPerson: TerminalClipboard.isButton(bytes))
        }
        view.canReceivePaste = { [weak self, weak view] in
            guard let self else { return false }
            return view === self.surface && self.acceptsInput
        }
        view.pasted = { [weak self] in self?.clipboard.used() }
        view.accessibilityIdentifier = "terminal-surface"
        return view
    }

    var acceptsInput: Bool { status == .ready || status == .restored }

    func toggleKeyboard() {
        if keyboardFocused { _ = surface.resignFirstResponder() }
        else { _ = surface.becomeFirstResponder() }
    }

    func dismissKeyboard() {
        if keyboardFocused { _ = surface.resignFirstResponder() }
    }

    func open(_ target: TerminalTarget, api: PDMuxAPI?) {
        if let active = self.target, active == target, runner != nil || isDemo { return }
        close()
        self.target = target
        self.api = api
        surface = makeSurface()
        instance = UUID()
        #if DEBUG
        if api == nil {
            isDemo = true
            demoLine = ""
            status = .ready
            render("\u{1b}[32mworkspace@build-mac\u{1b}[0m ~/work\r\n$ git status --short\r\n$ ")
            return
        }
        #endif
        resume()
    }

    func resume() {
        guard runner == nil, let api, let target, status != .ended, status != .unavailable else { return }
        let id = UUID()
        runID = id
        runner = Task { [weak self] in
            await self?.connect(api: api, hostID: target.hostID, id: id)
            guard self?.runID == id else { return }
            self?.runner = nil
        }
    }

    func openSSH(endpoint: SSHEndpoint, authentication: SSHAuthentication) {
        close()
        isDirect = true
        target = TerminalTarget(hostID: endpoint.host, name: nil, kind: .shell, intent: "create")
        surface = makeSurface()
        status = .connecting
        let known = UserDefaults.standard.string(forKey: endpoint.trustKey)
        let id = runID
        let size = (cols: cols, rows: rows)
        let (stream, events) = AsyncStream<SSHEvent>.makeStream(bufferingPolicy: .bufferingOldest(256))
        let report = SSHReport(events: events)

        runner = Task { [weak self] in
            let connector = Task { [weak self] in
                do {
                    let connection = try await SSHConnection.connect(
                        to: endpoint, authentication: authentication, knownKey: known,
                        columns: size.cols, rows: size.rows, report: report
                    )
                    guard let self, self.runID == id, !Task.isCancelled else {
                        connection.close()
                        return
                    }
                    self.ssh = connection
                    connection.resize(columns: self.cols, rows: self.rows)
                } catch {
                    report.stop(error)
                }
            }
            let deadline = Task {
                do { try await Task.sleep(for: .seconds(20)) } catch { return }
                report.stop(SSHDeadline())
            }
            defer { deadline.cancel(); connector.cancel(); events.finish() }

            for await event in stream {
                guard let self, self.runID == id, !Task.isCancelled else { return }
                switch event {
                case .ready:
                    self.status = .ready
                    deadline.cancel()
                case .output(let bytes):
                    self.surface.feed(byteArray: [UInt8](bytes)[...])
                }
            }
            guard let self, self.runID == id else { return }
            self.ssh?.close()
            self.ssh = nil
            self.runner = nil
            self.sshFailure = report.failure
            self.status = report.failure == nil ? .ended : .unavailable
        }
    }

    func pause() {
        guard runner != nil else { return }
        interrupt()
        status = target?.kind == .shell ? .ended : .reconnecting
    }

    func close() {
        dismissKeyboard()
        keyboardFocused = false
        interrupt()
        target = nil
        api = nil
        sshFailure = nil
        clipboard.forget()
        isDirect = false
        isDemo = false
        status = .idle
        instance = UUID()
    }

    private func interrupt() {
        runID = UUID()
        runner?.cancel()
        runner = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        output?.finish()
        output = nil
        ssh?.close()
        ssh = nil
    }

    private func connect(api: PDMuxAPI, hostID: String, id: UUID) async {
        var attempts = 0
        guard let request = try? api.terminalRequest(hostID: hostID) else { status = .unavailable; return }

        while !Task.isCancelled, let target, runID == id {
            status = attempts == 0 && status != .reconnecting ? .connecting : .reconnecting
            missedInput = false
            sequence = nil
            let connection = network.webSocketTask(with: request)
            connection.maximumMessageSize = 1_048_576
            socket = connection
            let (frames, sender) = AsyncStream<String>.makeStream(bufferingPolicy: .bufferingOldest(256))
            output = sender
            connection.resume()

            let writer = Task {
                do {
                    for await frame in frames { try await connection.send(.string(frame)) }
                } catch {
                    connection.cancel(with: .goingAway, reason: nil)
                }
            }
            let deadline = Task {
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                connection.cancel(with: .goingAway, reason: nil)
            }
            let heartbeat = Task {
                do {
                    while !Task.isCancelled {
                        try await Task.sleep(for: .seconds(10))
                        connection.sendPing { error in
                            if error != nil { connection.cancel(with: .goingAway, reason: nil) }
                        }
                    }
                } catch {
                    connection.cancel(with: .goingAway, reason: nil)
                }
            }

            send(type: "open", fields: ["target": targetJSON(target)])
            do {
                while !Task.isCancelled, runID == id, socket === connection {
                    let message = try await connection.receive()
                    guard !Task.isCancelled, runID == id, socket === connection else { break }
                    if receive(message) == "ready" {
                        deadline.cancel()
                        attempts = 0
                    }
                    if status == .ended || status == .unavailable { break }
                }
            } catch {
                if !Task.isCancelled, socket === connection,
                   let response = connection.response as? HTTPURLResponse, [401, 403, 404].contains(response.statusCode) {
                    status = .unavailable
                }
            }

            deadline.cancel()
            heartbeat.cancel()
            sender.finish()
            writer.cancel()
            connection.cancel(with: .goingAway, reason: nil)
            guard !Task.isCancelled, runID == id, socket === connection else { return }
            output = nil
            socket = nil
            guard status != .ended, status != .unavailable else { return }
            guard target.kind != .shell else { status = .ended; return }
            attempts = min(attempts + 1, 6)
            status = .reconnecting
            let seconds = min(20, 1 << (attempts - 1))
            do { try await Task.sleep(for: .seconds(Double(seconds) * Double.random(in: 0.8...1.2))) }
            catch { return }
        }
    }

    private func targetJSON(_ target: TerminalTarget) -> [String: Any] {
        var value: [String: Any] = [
            "kind": target.kind == .shell ? "shell" : "session", "cols": cols, "rows": rows,
        ]
        value["backend"] = target.kind.backend
        value["session"] = target.name
        value["intent"] = target.kind == .shell ? nil : target.intent
        value["sessionId"] = target.sessionId
        value["tmuxId"] = target.tmuxId
        return value
    }

    /// Applies one message of the relay to this terminal and returns the type of its frame, or nil for
    /// a message that is not about this terminal.
    func receive(_ message: URLSessionWebSocketTask.Message) -> String? {
        guard let frame = parse(message) else { return nil }
        switch frame.type {
        case "ready":
            target?.intent = "attach"
            if let value = frame.sessionId { target?.sessionId = value }
            if let value = frame.tmuxId { target?.tmuxId = value }
            if frame.backend == "native" { target?.kind = .native }
            takesMouse = frame.mouse == true
            status = frame.restored?.reason == "reboot" ? .restored : .ready
        case "screen":
            if let incoming = frame.sequence, incoming > (sequence ?? -1), let data = frame.data {
                sequence = incoming
                render(data)
            }
        case "output":
            if let data = frame.data { render(data) }
        case "clipboard":
            if let text = frame.text { clipboard.copy(text) }
        case "error":
            // The server pairs a failed open with exit. Allow the socket to report closure.
            status = .unavailable
        case "exit":
            if status != .unavailable { status = .ended }
        default:
            break
        }
        return frame.type
    }

    private func parse(_ message: URLSessionWebSocketTask.Message) -> TerminalFrame? {
        let content: Data
        switch message {
        case .string(let string): content = Data(string.utf8)
        case .data(let data): content = data
        @unknown default: return nil
        }
        guard let frame = try? JSONDecoder().decode(TerminalFrame.self, from: content),
              frame.termId == termID else { return nil }
        return frame
    }

    /// The engine of a native session answers its program on the host, where no screen has to be open.
    /// An answer from here would be a second one, which the program may read as typed text.
    private func render(_ data: String) {
        surface.feed(text: data, answering: target?.kind != .native)
    }

    private func send(type: String, fields: [String: Any]) {
        guard !missedInput, let output,
              let data = try? JSONSerialization.data(withJSONObject: fields.merging(["type": type, "termId": termID]) { current, _ in current }),
              let text = String(data: data, encoding: .utf8) else { return }
        if case .dropped = output.yield(text) {
            missedInput = true
            socket?.cancel(with: .goingAway, reason: nil)
        }
    }

    func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        guard source === surface, newCols > 0, newRows > 0 else { return }
        let width = min(1000, newCols)
        let height = min(500, newRows)
        guard width != cols || height != rows else { return }
        cols = width
        rows = height
        ssh?.resize(columns: cols, rows: rows)
        send(type: "resize", fields: ["cols": cols, "rows": rows])
    }

    /// A person's keys and the key bar. A paste comes through `pasted` and `answered`, and what the
    /// terminal sends by itself through `answered`.
    func send(source: TerminalView, data: ArraySlice<UInt8>) {
        submit(data, from: source, isPerson: true)
    }

    private func submit(_ data: ArraySlice<UInt8>, from source: TerminalView, isPerson: Bool) {
        guard source === surface, acceptsInput else { return }
        if isPerson { clipboard.used() }
        if let ssh {
            ssh.send(data)
            return
        }
        // A mouse report in the older encoding is no text from column 96 on, so it goes as three numbers.
        // To a server that does not take them it stays what it was: lost where its bytes are no text.
        if takesMouse, data.count == 6, data.starts(with: [0x1b, 0x5b, 0x4d]) {
            let report = data.suffix(3).map { Int($0) - 32 }
            if report[0] >= 0, report[1] > 0, report[2] > 0 {
                send(type: "mouse", fields: ["button": report[0], "x": report[1], "y": report[2]])
                return
            }
        }
        guard let text = String(bytes: data, encoding: .utf8) else { return }
        #if DEBUG
        if isDemo {
            applyDemoInput(text)
            return
        }
        #endif
        send(type: "input", fields: ["data": text])
    }

    #if DEBUG
    private func applyDemoInput(_ input: String) {
        if input.hasPrefix("\u{1b}") { return }
        for key in input {
            switch key {
            case "\u{7f}", "\u{8}":
                if !demoLine.isEmpty {
                    demoLine.removeLast()
                    render("\r\u{1b}[K$ \(demoLine)")
                }
            case "\r", "\n", "\r\n":
                demoLine = ""
                render("\r\n$ ")
            case "\u{3}":
                demoLine = ""
                render("^C\r\n$ ")
            default:
                guard key.unicodeScalars.allSatisfy({ !CharacterSet.controlCharacters.contains($0) }) else { continue }
                demoLine.append(key)
                render(String(key))
            }
        }
    }
    #endif

    /// OSC 52 in the output. Only a direct SSH host copies this way: a PDMux server takes the sequence
    /// out of the output and sends a `clipboard` frame to one screen, and where it left the sequence in
    /// (an older agent, tmux) no screen may act on it, because every screen would.
    func clipboardCopy(source: TerminalView, content: Data) {
        guard source === surface, isDirect else { return }
        clipboard.copy(content)
    }

    func setTerminalTitle(source: TerminalView, title: String) {}
    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    func scrolled(source: TerminalView, position: Double) {}
    func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}

    func scrollHistory(_ delta: Int) {
        send(type: "viewport", fields: ["x": 0, "y": 0, "follow": false, "history": delta])
    }

    func followCursor() {
        send(type: "viewport", fields: ["x": 0, "y": 0, "follow": true])
    }
}

final class PDMuxTerminalView: TerminalView {
    var focusChanged: ((Bool) -> Void)?
    /// Checking the clipboard types does not count as a person using this terminal.
    var canReceivePaste: (() -> Bool)?
    var pasted: (() -> Void)?
    /// What the terminal sends by itself: answers to a program's queries, the focus, and mouse reports.
    /// SwiftTerm sends the text of a paste this way too.
    var answered: (([UInt8]) -> Void)?
    private nonisolated static let focusIn = Array("\u{1b}[I".utf8)
    private nonisolated static let focusOut = Array("\u{1b}[O".utf8)
    /// Set while the terminal reads output whose queries are not its to answer.
    private var isMuted = false

    /// Reads a program's output. Without `answering`, the terminal keeps its answers to the queries in
    /// it to itself. What it says at any other time is not an answer and still goes: a paste, the mouse,
    /// and the focus, which it also reports at once when a program asks to follow it.
    func feed(text: String, answering: Bool) {
        isMuted = !answering
        defer { isMuted = false }
        feed(text: text)
    }

    override func paste(_ sender: Any?) {
        guard canReceivePaste?() == true else { return }
        pasteString(UIPasteboard.general.string ?? "")
    }

    func pasteString(_ text: String) {
        guard canReceivePaste?() == true else { return }
        pasted?()
        let clean = TerminalClipboard.cleaned(text)
        guard !clean.isEmpty else { return }
        selectNone()
        pasteText(clean)
    }

    /// SwiftTerm would hand these to the delegate method that also gets a person's keys, on a later turn
    /// of the main queue, where nothing tells the two apart.
    override nonisolated func send(source: Terminal, data: ArraySlice<UInt8>) {
        let bytes = Array(data)
        // SwiftTerm parses on the turn that feeds it, and gives its answers here before `feed` returns.
        let isMuted = Thread.isMainThread && MainActor.assumeIsolated { self.isMuted }
        if isMuted, bytes != Self.focusIn, bytes != Self.focusOut { return }
        DispatchQueue.main.async { [weak self] in
            MainActor.assumeIsolated { self?.answered?(bytes) }
        }
    }

    func applyPalette() {
        nativeBackgroundColor = UIColor.terminalBackground.resolvedColor(with: traitCollection)
        nativeForegroundColor = traitCollection.userInterfaceStyle == .dark
            ? UIColor(white: 0.92, alpha: 1) : UIColor(white: 0.12, alpha: 1)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        applyPalette()
        focusChanged?(window != nil && isFirstResponder)
    }

    override func becomeFirstResponder() -> Bool {
        let focused = super.becomeFirstResponder()
        if focused { focusChanged?(true) }
        return focused
    }

    override func resignFirstResponder() -> Bool {
        let resigned = super.resignFirstResponder()
        if resigned { focusChanged?(false) }
        return resigned
    }
}

extension UIColor {
    static let terminalBackground = UIColor { traits in
        traits.userInterfaceStyle == .dark ? UIColor(white: 0.09, alpha: 1) : .systemBackground
    }
}

private struct TerminalFrame: Decodable {
    struct Restore: Decodable { let reason: String }
    let type: String
    let termId: String
    let backend: String?
    let sessionId: String?
    let tmuxId: String?
    let restored: Restore?
    let data: String?
    let text: String?
    let sequence: Int?
    let mouse: Bool?
}

struct TerminalSurface: UIViewRepresentable {
    let session: TerminalSession

    func makeUIView(context: Context) -> TerminalView { session.surface }
    func updateUIView(_ view: TerminalView, context: Context) {}
}
