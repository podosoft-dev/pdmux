// A local clipboard source for Safari in a disposable simulator only.
import SwiftUI
import UIKit

@main
struct ClipboardSource: App {
    var body: some Scene {
        WindowGroup {
            Text("Safari clipboard check").task {
                guard ProcessInfo.processInfo.arguments.contains("--browser-clipboard") else { return }
                let format = UIGraphicsImageRendererFormat()
                format.scale = 1
                let image = UIGraphicsImageRenderer(size: CGSize(width: 60, height: 40), format: format).image { renderer in
                    UIColor.red.setFill()
                    renderer.fill(CGRect(x: 0, y: 0, width: 60, height: 40))
                }
                UIPasteboard.general.image = image
                try? await Task.sleep(for: .seconds(1))
                await UIApplication.shared.open(URL(string: "http://127.0.0.1:5245/?phone&lang=en")!)
            }
        }
    }
}
