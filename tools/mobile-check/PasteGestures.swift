import XCTest

/// Simulator-only. The application under test is the debug demo, with input recorded at its sink.
final class PasteGestures: XCTestCase {
    @MainActor
    func testPasteGestures() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["--demo", "-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        let started = Date()
        app.launch()
        let show = app.buttons["Show Keyboard"]
        let paste = app.descendants(matching: .any).matching(identifier: "terminal-paste").firstMatch
        let screen = app.descendants(matching: .any).matching(identifier: "terminal-surface").firstMatch
        func shot(_ name: String) {
            print("TC-PDTERM-307 elapsed", name, Date().timeIntervalSince(started))
            let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            capture.name = name
            capture.lifetime = .keepAlways
            add(capture)
        }
        defer { shot("terminal-final") }
        if show.waitForExistence(timeout: 10) {
            show.tap()
        } else if !paste.exists {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.4)).tap()
        }
        guard paste.waitForExistence(timeout: 8) else {
            print(app.debugDescription)
            return XCTFail("No key row in the active terminal")
        }
        print("TC-PDTERM-307 paste key", paste.frame, paste.label, "keyboard", app.keyboards.count)
        XCTAssertTrue(paste.isEnabled)
        XCTAssertGreaterThanOrEqual(paste.frame.width, 44)
        XCTAssertGreaterThanOrEqual(paste.frame.height, 44)
        paste.tap()
        Thread.sleep(forTimeInterval: 1)
        shot("terminal-key")
        let origin = app.coordinate(withNormalizedOffset: .zero)
        let point = screen.exists ? screen.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45))
            : origin.withOffset(CGVector(dx: app.frame.midX, dy: paste.frame.minY - 92))
        point.press(forDuration: 1.1)
        let action = app.descendants(matching: .any).matching(NSPredicate(
            format: "label == 'Paste' AND identifier != 'terminal-paste'"
        )).firstMatch
        guard action.waitForExistence(timeout: 5) else {
            print(app.debugDescription)
            return XCTFail("The system Paste menu did not appear")
        }
        print("TC-PDTERM-307 menu", action.frame, action.identifier)
        XCTAssertLessThan(action.frame.midY, paste.frame.minY)
        shot("terminal-menu")
        action.tap()
        Thread.sleep(forTimeInterval: 1)
        shot("terminal-after-menu")
        XCTAssertTrue(paste.isHittable)
        let start = origin.withOffset(CGVector(dx: app.frame.midX, dy: paste.frame.minY - 190))
        start.press(forDuration: 0.08, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 140)))
        Thread.sleep(forTimeInterval: 0.8)
        shot("terminal-history")
        paste.tap()
        Thread.sleep(forTimeInterval: 1)
        XCTAssertTrue(paste.isHittable)
        print("TC-PDTERM-307 tapped key, long-press menu, drag and key")
    }
}
