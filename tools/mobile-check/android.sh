#!/usr/bin/env bash
set -euo pipefail
test "$RUNNER_OS" = Linux && test "$GITHUB_ACTIONS" = true || exit 2
export PATH="$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
export ART="$RUNNER_TEMP/screens"
export ANDROID_USER_HOME="$HOME/.android"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
export ANDROID_EMULATOR_HOME="$ANDROID_USER_HOME"
mkdir -p "$ART" "$ANDROID_AVD_HOME"
python3 tools/mobile-check/phone-layout.py
df -h /
if ! test -w /dev/kvm; then sudo setfacl -m "u:$(id -un):rw" /dev/kvm; fi
image='system-images;android-34;google_apis;x86_64'
command -v sdkmanager
# New x86 images require space for the full default userdata partition even
# when a smaller value was requested. This hosted job builds no native code.
if [[ $(df -Pk / | awk 'NR==2 {print $4}') -lt 16777216 ]]; then
  for path in "$ANDROID_HOME"/ndk/*; do
    [[ -f "$path/package.xml" ]] || continue
    sdkmanager --uninstall "ndk;${path##*/}" > "$RUNNER_TEMP/ndk.log"
    df -h /
    if [[ $(df -Pk / | awk 'NR==2 {print $4}') -ge 16777216 ]]; then break; fi
  done
fi
sdkmanager --install emulator platform-tools "$image" > "$RUNNER_TEMP/sdk.log" || { tail -c 1400 "$RUNNER_TEMP/sdk.log"; exit 1; }
emulator -accel-check
echo no | avdmanager create avd --name phone --device pixel_5 --package "$image" --path "$ANDROID_AVD_HOME/phone.avd"
avdmanager list avd
if [[ ! -f "$ANDROID_AVD_HOME/phone.ini" ]]; then
  test -f "$ANDROID_AVD_HOME/phone.avd/config.ini"
  printf 'avd.ini.encoding=UTF-8\npath=%s/phone.avd\ntarget=android-34\n' "$ANDROID_AVD_HOME" > "$ANDROID_AVD_HOME/phone.ini"
fi
emulator -list-avds
df -h /
emulator -avd phone -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics -gpu swiftshader -cores 2 -memory 2600 >"$RUNNER_TEMP/avd.log" 2>&1 &
avd=$!
cleanup(){
  if [[ -n ${server:-} ]]; then kill "$server" || true; fi
  if [[ -n ${avd:-} ]]; then kill "$avd" || true; fi
}
trap cleanup EXIT
bun ci > "$RUNNER_TEMP/install.log"
for p in desktop-protocol protocol core ui; do bun run --cwd "packages/$p" build; done
cd apps/web
bunx --bun svelte-kit sync
test -f "node_modules/\$app/tsconfig.json"
../../node_modules/.bin/vite --config test/picture-paste-ui/vite.config.ts > "$RUNNER_TEMP/fixture.log" 2>&1 &
server=$!
cd ../..
for _ in {1..120}; do
  kill -0 "$avd" || { tail -40 "$RUNNER_TEMP/avd.log"; exit 1; }
  if adb shell getprop sys.boot_completed 2>/dev/null | grep -q 1; then break; fi
  sleep 2
done
adb shell getprop ro.build.version.release
test "$(adb shell getprop sys.boot_completed | tr -d '\r')" = 1
adb get-serialno | grep '^emulator-'
adb shell svc power stayon true
adb shell settings put system screen_off_timeout 1800000
adb shell pm list packages | grep -iE 'chrome|browser|webview'
adb shell dumpsys package com.android.chrome | grep 'versionName='
adb shell input keyevent 82
adb shell settings put secure show_ime_with_hard_keyboard 1
adb shell 'echo "chrome --disable-fre --no-first-run --no-default-browser-check --disable-search-engine-choice-screen" > /data/local/tmp/chrome-command-line'
adb shell am set-debug-app --persistent com.android.chrome
adb reverse tcp:5245 tcp:5245
wait_for_browser() {
  adb forward tcp:9222 localabstract:chrome_devtools_remote
  for _ in {1..60}; do
    if curl --max-time 2 -fs http://127.0.0.1:9222/json/version > "$RUNNER_TEMP/version" && grep -q Chrome "$RUNNER_TEMP/version"; then
      cat "$RUNNER_TEMP/version"
      return
    fi
    sleep 1
  done
  return 1
}
# Let the emulator finish initializing before starting Chrome. During its
# first boot Android can kill every client of the Play Services font provider.
sleep 65
adb shell am start -W -a android.intent.action.VIEW -d http://127.0.0.1:5245/stored/0 com.android.chrome
wait_for_browser
adb exec-out screencap -p > "$ART/first.png"
python3 tools/mobile-check/chrome-ready.py
sleep 2
adb shell am start -W -a android.intent.action.VIEW -d 'http://127.0.0.1:5245/?phone=1' com.android.chrome
wait_for_browser
sleep 4
python3 tools/mobile-check/chrome-ready.py
adb exec-out screencap -p > "$ART/ready.png"
if ! node tools/mobile-check/android.mjs > "$RUNNER_TEMP/attempt.log" 2>&1; then
  cat "$RUNNER_TEMP/attempt.log"
  tail -30 "$RUNNER_TEMP/fixture.log"
  adb logcat -d | grep -Ei 'am_crash|Killing .*chrome|Fatal signal|crash_dump|FATAL EXCEPTION|chrome.*(died|kill|crash)|lmkd|ANR in' | tail -16 || true
  tail -10 "$RUNNER_TEMP/avd.log"
  adb exec-out screencap -p > "$ART/error.png"
  grep -Eq "Target page, context or browser has been closed|socket hang up" "$RUNNER_TEMP/attempt.log" || exit 1
  sleep 10
  adb shell am start -W -a android.intent.action.VIEW -d 'http://127.0.0.1:5245/?phone=2' com.android.chrome
  wait_for_browser
  sleep 5
  node tools/mobile-check/android.mjs
else
  cat "$RUNNER_TEMP/attempt.log"
fi
