#!/usr/bin/env bash
# Run only inside this workflow's temporary copy of the application.
set -euo pipefail
test "$RUNNER_OS" = macOS && test "$GITHUB_ACTIONS" = true || exit 2
cd apps/ios
xcodebuild -version
device=$(xcrun simctl list devices available --json | jq -er '[.devices | to_entries | sort_by(.key)[] | select(.key | contains("iOS-26")) | .value[] | select(.name | startswith("iPhone"))] | last | .udid')
log=$RUNNER_TEMP/gestures.log
result=$RUNNER_TEMP/gestures.xcresult
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
xcrun simctl boot "$device" || xcrun simctl bootstatus "$device" -b
echo "Simulator booted at $(date -u)"
mkdir -p "$RUNNER_TEMP/screens"
(
  for second in {1..8}; do
    sleep 60
    tail -4 "$log" | cut -c1-180
    xcrun simctl io "$device" screenshot "$RUNNER_TEMP/screens/state-$second.png" || true
  done
) &
watcher=$!
trap 'kill "$watcher" 2>/dev/null || true' EXIT
allowance=720
if [[ "$SURFACE" == safari ]]; then
  allowance=420
  # Start WebKit and compile the fixture while Xcode builds the clipboard source.
  xcrun simctl bootstatus "$device" -b
  xcrun simctl openurl "$device" 'http://127.0.0.1:5245/?phone&lang=en&warmup'
fi
xcodebuild test -project PDMux.xcodeproj -scheme PDMux -destination "id=$device" \
  -test-timeouts-enabled YES -default-test-execution-time-allowance "$allowance" \
  -parallel-testing-enabled NO -skipPackagePluginValidation -onlyUsePackageVersionsFromResolvedFile \
  -clonedSourcePackagesDirPath "$RUNNER_TEMP/packages" -resultBundlePath "$result" 2>&1 \
  | tee "$log" | grep -E 'error:|TC-PDTERM|Test Case|Test Suite|\*\* TEST|warning: .*PDMux|Wait for .*idle' || true
kill "$watcher" 2>/dev/null || true
xcrun xcresulttool export attachments --path "$result" --output-path "$RUNNER_TEMP/export" || true
find "$RUNNER_TEMP/export" \( -iname '*.png' -o -iname '*.jpg' -o -iname '*.jpeg' \) -exec cp {} "$RUNNER_TEMP/screens/" \; || true
if ! grep -q '\*\* TEST SUCCEEDED \*\*' "$log"; then
  tail -100 "$log" | cut -c1-230
fi
if [[ "$SURFACE" == safari ]]; then
  python3 ../../tools/mobile-check/safari-result.py
  grep -q 'TC-PDTERM-304 Safari gesture completed' "$log"
  grep -q '\*\* TEST SUCCEEDED \*\*' "$log"
  exit 0
fi
path=$(xcrun simctl get_app_container "$device" dev.podosoft.pdmux.ios data)
python3 - "$path/Documents/paste-input.bin" <<'PY'
from pathlib import Path
import sys
payload = Path(sys.argv[1]).read_bytes()
print("TC-PDTERM-307 demo input", repr(payload))
assert payload == "\ubd99\uc774\uae30 paste".encode() * 3
PY
grep -q 'TC-PDTERM-307 tapped key' "$log"
grep -q '\*\* TEST SUCCEEDED \*\*' "$log"
