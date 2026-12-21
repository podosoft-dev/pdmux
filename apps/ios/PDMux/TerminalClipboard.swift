import UIKit

/// What a program in a terminal copied (OSC 52), put on this device's clipboard.
///
/// A host decides when a copy arrives, so one counts only while a person is using that terminal here.
/// A PDMux server already picks the one screen somebody used within five seconds; this is the same
/// question asked on the device, with room for the round trip. For a direct SSH host it is the only one.
///
/// The text is never shown or logged: it is whatever the person selected.
@MainActor
final class TerminalClipboard {
    /// How long after a person's input a copy is still theirs.
    static let window = Duration.seconds(10)
    /// The longest text: in UTF-16 units from a server, as its contract counts, in bytes from a direct
    /// SSH host. A longer one is dropped whole, since half of a selection is worse than none.
    static let longest = 262_144

    private let pasteboard: UIPasteboard
    private let now: () -> ContinuousClock.Instant
    private var usedAt: ContinuousClock.Instant?

    init(pasteboard: UIPasteboard = .general, now: @escaping () -> ContinuousClock.Instant = { .now }) {
        self.pasteboard = pasteboard
        self.now = now
    }

    /// A person typed, pasted, or used a mouse button in the terminal.
    func used() { usedAt = now() }

    /// Another terminal took the place of the one that was used.
    func forget() { usedAt = nil }

    func copy(_ text: String) {
        guard text.utf16.count <= Self.longest else { return }
        put(text)
    }

    func copy(_ bytes: Data) {
        guard bytes.count <= Self.longest, let text = String(data: bytes, encoding: .utf8) else { return }
        put(text)
    }

    private func put(_ text: String) {
        guard let usedAt, now() - usedAt <= Self.window else { return }
        let kept = Self.cleaned(text)
        // An empty copy would wipe the clipboard.
        guard !kept.isEmpty else { return }
        pasteboard.string = kept
    }

    /// Control characters other than tabs and line breaks go: an escape that survived could end another
    /// terminal's bracketed paste and run what follows it.
    static func cleaned(_ text: String) -> String {
        String(String.UnicodeScalarView(text.unicodeScalars.filter(isText)))
    }

    private static func isText(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x09, 0x0a, 0x0d, 0x20..<0x7f: true
        default: scalar.value >= 0xa0
        }
    }

    /// Whether something the terminal itself sent is a mouse button a person pressed, dragged, or
    /// released. Everything else it sends is not a person's: answers to a program's queries, the focus,
    /// the wheel, and a pointer that only passes over.
    static func isButton(_ bytes: [UInt8]) -> Bool {
        guard bytes.starts(with: [0x1b, 0x5b]) else { return false }
        let report = bytes.dropFirst(2)
        // The oldest form: the button plus 32 and two coordinates, one character each.
        if report.first == UInt8(ascii: "M") {
            return report.count >= 4 && isHeld(Int(report[report.startIndex + 1]) - 32)
        }
        guard let text = String(bytes: report, encoding: .ascii), let end = text.last, end == "M" || end == "m" else {
            return false
        }
        let isSGR = text.hasPrefix("<")
        let fields = text.dropFirst(isSGR ? 1 : 0).dropLast().split(separator: ";", omittingEmptySubsequences: false)
        guard fields.count == 3, fields.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }),
              let button = Int(fields[0]) else { return false }
        return isHeld(isSGR ? button : button - 32)
    }

    /// Bit 64 is the wheel, bit 32 is motion, and motion with both low bits set holds no button.
    /// Shift, Alt, and Control add 4, 8, and 16, so a number is never compared whole.
    private static func isHeld(_ button: Int) -> Bool {
        let isPassing = button & 32 != 0 && button & 3 == 3
        return button & 64 == 0 && !isPassing
    }
}
