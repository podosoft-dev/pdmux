import XCTest

final class SafariPaste: XCTestCase {
    @MainActor
    func testBrowserClipboard() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        let safari = XCUIApplication(bundleIdentifier: "com.apple.mobilesafari")
        func shot(_ name: String) {
            let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            capture.name = name
            capture.lifetime = .keepAlways
            add(capture)
        }
        app.launchArguments = ["--demo", "--browser-clipboard"]
        app.launch()
        defer { shot("safari-result") }
        guard safari.wait(for: .runningForeground, timeout: 60) else {
            return XCTFail("The simulator did not open Safari")
        }
        let button = safari.webViews.buttons["Paste"].firstMatch
        let next = safari.webViews.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Next keys'")).firstMatch
        let offer = safari.webViews.buttons.matching(NSPredicate(format: "label CONTAINS '180×48'")).firstMatch
        let web = safari.webViews.firstMatch
        let tip = safari.buttons["xmark.circle.fill"].firstMatch
        // Safari can be foregrounded on its start page while the terminal is
        // still loading. Keep this wait separate from the gesture attempts.
        let deadline = ProcessInfo.processInfo.systemUptime + 150
        while !offer.exists && !next.exists && !button.exists {
            if ProcessInfo.processInfo.systemUptime >= deadline {
                shot("safari-not-ready")
                return XCTFail("Safari did not expose the terminal controls")
            }
            if tip.exists && tip.isHittable { tip.tap() }
            _ = next.waitForExistence(timeout: 3)
        }
        print("TC-PDTERM-304 Safari terminal ready")
        var focused = false
        for _ in 0..<14 {
            if tip.exists && tip.isHittable {
                tip.tap()
                continue
            }
            // The first key page can extend behind Safari's toolbar before focus.
            // Open the keyboard on the terminal before paging through the keys.
            if !focused {
                if !offer.waitForExistence(timeout: 1) && !next.exists && !button.exists { continue }
                shot("safari-before")
                web.coordinate(withNormalizedOffset: CGVector(dx: 0.44, dy: 0.45)).tap()
                Thread.sleep(forTimeInterval: 1.6)
                focused = safari.keyboards.count == 1
                print("TC-PDTERM-304 Safari focus", focused)
                continue
            }
            if button.waitForExistence(timeout: 1) && button.isHittable { break }
            if next.exists && next.isHittable {
                print("TC-PDTERM-304 Safari next keys", next.frame)
                next.tap()
                continue
            }
        }
        guard button.exists && button.isHittable else {
            shot("safari-missing-key")
            print(safari.debugDescription)
            return XCTFail("No reachable Paste button appeared in Safari")
        }
        print("TC-PDTERM-304 Safari key", button.frame, "keyboard", safari.keyboards.count)
        shot("safari-keyboard")
        XCTAssertEqual(safari.keyboards.count, 1)
        let frame = button.frame
        // Safari's one-item Paste bubble is directly above the leftmost key.
        // Safari waits for the user's answer and does not become idle until
        // then. Send the tap in device coordinates, using the system UI.
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let popup = system.coordinate(withNormalizedOffset: .zero).withOffset(
            CGVector(dx: frame.maxX, dy: frame.minY - 23))
        button.tap()
        Thread.sleep(forTimeInterval: 1.3)
        shot("safari-paste")
        popup.tap()
        print("TC-PDTERM-304 tapped the Safari Paste bubble")
        Thread.sleep(forTimeInterval: 4)
        print("TC-PDTERM-304 Safari gesture completed")
    }
}
