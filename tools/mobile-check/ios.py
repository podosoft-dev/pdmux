"""Instrument the simulator's demo input sink in a disposable checkout."""
from pathlib import Path
import os
import re
import shutil
import sys

def replace(path, old, new, count=1):
    data = path.read_text()
    assert data.count(old) == count, (path, old)
    path.write_text(data.replace(old, new))

if os.getenv("GITHUB_ACTIONS") != "true" or os.getenv("RUNNER_OS") != "macOS":
    sys.exit("Only for disposable macOS runners")
root = Path("apps/ios")
project = root / "PDMux.xcodeproj/project.pbxproj"
replace(project, "bundle.unit-test", "bundle.ui-testing")
replace(project, 'BUNDLE_LOADER = "$(TEST_HOST)"; ', "", 2)
replace(project, 'TEST_HOST = "$(BUILT_PRODUCTS_DIR)/PDMux.app/PDMux";', "TEST_TARGET_NAME = PDMux;", 2)
replace(project, "path = PDMuxTests;", "path = GestureTests;")
suite = root / "GestureTests"
suite.mkdir()
if os.getenv("SURFACE") == "safari":
    # Only a clipboard source is needed for Safari. Avoid resolving the terminal's dependencies.
    data = project.read_text()
    data = re.sub(r'(packageReferences|packageProductDependencies) = \([^)]*\);', r'\1 = ();', data)
    data = re.sub(r'files = \(100[^)]*\);', 'files = ();', data)
    data = re.sub(r'(?m)^ +10000000000000000000002[0-9A] = .*\n', '', data)
    project.write_text(data)
    source = root / "PDMux"
    for file in source.glob("*.swift"):
        file.rename(root / file.name)
    shutil.copyfile(Path(__file__).with_name("ClipboardSource.swift"), source / "ClipboardSource.swift")
    shutil.copyfile(Path(__file__).with_name("SafariPaste.swift"), suite / "SafariPaste.swift")
    sys.exit(0)
shutil.copyfile(Path(__file__).with_name("PasteGestures.swift"), suite / "PasteGestures.swift")
session = root / "PDMux/TerminalSession.swift"
replace(session, "isDemo = true", r'''isDemo = true
            UIPasteboard.general.string = "\u{bd99}\u{c774}\u{ae30} paste"
            try! Data().write(to: traceURL)
            // A finite screen for XCUI's idle checks, and real scrollback for the drag.
            render("\u{1b}[2 q" + (1...64).map { "history row \($0)\r\n" }.joined())''')
replace(session, "    private func applyDemoInput(_ input: String) {", '''
    private var traceURL: URL {
        URL.documentsDirectory.appendingPathComponent("paste-input.bin")
    }

    private func applyDemoInput(_ input: String) {
        let file = try! FileHandle(forWritingTo: traceURL)
        try! file.seekToEnd()
        try! file.write(contentsOf: Data(input.utf8))
        try! file.close()''')
