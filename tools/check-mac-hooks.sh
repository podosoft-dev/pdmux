#!/usr/bin/env bash
# This exercise is only for a fresh GitHub-hosted macOS VM.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == macOS ]]
[[ "$(id -u)" != 0 && "$(uname -s)" == Darwin ]]
plist=/Library/LaunchDaemons/dev.pdmux.agent.plist
for path in "$plist" /opt/pdmux /etc/pdmux /usr/local/bin/pdmux-agent "$HOME/.claude" "$HOME/.config/opencode"; do
  if [[ -e "$path" || -L "$path" ]]; then echo "Refusing an existing install: $path"; exit 1; fi
done
umask 077
work=$(mktemp -d "$RUNNER_TEMP/hooks.XXXXXX")
export work
bin="$RUNNER_TEMP/pdmux-agent"
sw_vers -productVersion
uname -m
"$bin" --version
# Local protocol fixture. No host registration, account credential or public service.
cat > "$work/server.ts" <<'TS'
import { writeFileSync } from 'node:fs';
const id = crypto.randomUUID();
const fixture = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch(req, server) {
    if (server.upgrade(req)) return;
    if (req.method === 'POST' && new URL(req.url).pathname === '/api/agent/enroll') {
      return Response.json({hostId:id,hostLabel:'temporary',token:crypto.randomUUID(),tokenId:crypto.randomUUID(),tokenName:'fixture'});
    }
    if (new URL(req.url).pathname === '/test-binary') return new Response(Bun.file(process.env.RUNNER_TEMP+'/pdmux-agent'));
    return new Response('Unknown path',{status:404});
  },
  websocket:{
    // Doctor only reads. Send the welcome as soon as the socket opens.
    open(ws) { ws.send(JSON.stringify({type:'welcome',hostId:id,config:{}})); },
    message(_, frame) {
      const state = JSON.parse(frame.toString()).hookState;
      if (state?.programs) writeFileSync(process.env.work+'/reports',
        JSON.stringify(state.programs.map(({id, state, reason}) => ({id, state, reason}))));
    }
  }
});
writeFileSync(process.env.work+'/origin', 'http://127.0.0.1:'+fixture.port);
TS
bun "$work/server.ts" &
fixture=$!
cleanup() {
  if [[ -f "$plist" ]]; then sudo launchctl bootout system "$plist" || true; fi
  if [[ -n "${agent:-}" ]]; then kill "$agent" || true; fi
  kill "$fixture" || true
}
trap cleanup EXIT
for _ in {1..30}; do [[ -f "$work/origin" ]] && break; sleep 0.2; done
origin=$(cat "$work/origin")
# The real lsof test needs a listening socket owned by this user on the fresh VM.
(cd agent && go test -count=1 -p 1 ./internal/collect)
desktop="$work/home"
link="$desktop/Library/Application Support/pdmux-desktop/runtime/local-agent/test/pdmux-link-desk-lab"
mkdir -p "$(dirname "$link")" "$desktop/.codex"
cp "$bin" "$link"
# This process and its synthetic identity never leave the loopback fixture.
printf '{"server":"%s","hostname":"local","token":"local-fixture-only","hooks":false,"serviceRepair":false}\n' "$origin" > "$work/config.json"
HOME="$desktop" PDMUX_STATE_DIR="$work/state" "$link" run --config "$work/config.json" > "$work/desktop.log" 2>&1 &
agent=$!
sleep 2
kill -0 "$agent"
for path in "$link" ""; do
  command=$(BIN="$path" bun -e 'import {hookCommandLine} from "./packages/core/src/hook-state.ts";console.log(hookCommandLine(process.env.BIN||null,"install","codex"))')
  HOME="$desktop" PDMUX_CONFIG="$work/config.json" /bin/zsh -f -c "$command"
  test -s "$desktop/.codex/hooks.json"
  test "$(stat -f %Su "$desktop/.codex/hooks.json")" = "$(id -un)"
  echo "Codex hooks owned by the desktop user (explicit path length ${#path})"
done
kill "$agent"
wait "$agent" || true
agent=
if HOME="$desktop" /bin/zsh -f -c "$command" 2>"$work/stopped"; then exit 1; fi
grep -q 'pdmux agent is not running' "$work/stopped"
echo "The command refused a stopped desktop"

# Only version responses are needed to trigger the automatic hook installer.
mkdir -p "$HOME/.claude" "$HOME/.config/opencode"
for name in claude opencode; do
  path="/usr/local/bin/$name"
  [[ ! -e "$path" && ! -L "$path" ]]
  version=2.1.353
  if [[ $name == opencode ]]; then version=1.18.29; fi
  printf '#!/bin/sh\nif [ "$1" = --version ]; then echo "%s"; fi\n' "$version" >"$work/$name"
  sudo install -m 755 "$work/$name" "$path"
done
version=$(awk -F'"' '/^var AgentVersion = / { print $2 }' agent/internal/cli/version.go)
hash=$(shasum -a 256 "$bin" | cut -d' ' -f1)
sed -e "s|@@ORIGIN@@|$origin|g" -e "s|@@VERSION@@|$version|g" \
  -e "s/linux-amd64)/darwin-$(uname -m))/" -e 's|/agent/0.0.0/pdmux-agent-linux-amd64|/test-binary|' \
  -e "s/$(printf '%064d' 0)/$hash/" apps/web/src/lib/server/install-script/install.sh > "$work/install.sh"
# The non-redeemable fixture from the Go tests never works on a real server.
PDMUX_CODE=$(awk -F'"' '/^[[:space:]]*enrollCode = "/ {print $2; exit}' agent/internal/cli/enroll_test.go)
test -n "$PDMUX_CODE"
export PDMUX_CODE
status=0
sudo --preserve-env=PDMUX_CODE sh "$work/install.sh" || status=$?
unset PDMUX_CODE
echo "Installer exit $status"
if [[ $status != 0 && $status != 6 ]]; then exit "$status"; fi
user=$(id -un)
owner=$(sudo /usr/libexec/PlistBuddy -c 'Print :UserName' "$plist")
program=$(sudo /usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$plist")
echo "Installer $user, service user $owner, service executable $program"
test "$owner" = "$user"
# placeExec keeps the original binary when this account can replace it.
case "$program" in
  /usr/local/bin/pdmux-agent|/opt/pdmux/bin/pdmux-agent) ;;
  *) exit 1 ;;
esac
ls -ld "$(dirname "$program")" "$program"
test -w "$(dirname "$program")"
test ! -L /usr/local/bin/pdmux-agent
test "$(shasum -a 256 "$program" | cut -d' ' -f1)" = "$hash"
test "$("$program" --version)" = "$version"
for _ in {1..20}; do
  pid=$(sudo launchctl print system/dev.pdmux.agent | awk '$1 == "pid" && !seen++ {print $3}')
  if [[ "$pid" =~ ^[0-9]+$ ]] && ps -p "$pid" -o uid=,command= > "$work/running"; then
    if grep -Eq "^ *$(id -u) +$program run( |$)" "$work/running"; then break; fi
  fi
  sleep 1
done
grep -E "^ *$(id -u) +$program run( |$)" "$work/running" || {
  sudo launchctl print system/dev.pdmux.agent | grep -E '^\s*(state|pid|last exit code|program) ='
  exit 1
}
echo "launchd runs the agent under the invoking account"
for hook in "$HOME/.claude/skills/pdmux-agent" "$HOME/.config/opencode/plugins/pdmux-activity.js"; do
  for _ in {1..45}; do [[ -e "$hook" ]] && break; sleep 1; done
  if [[ ! -e "$hook" && -f "$work/reports" ]]; then cat "$work/reports"; fi
  test "$(stat -f %Su "$hook")" = "$user"
  sudo test ! -e "/var/root/${hook#"$HOME/"}"
  echo "User hook installed: ${hook#"$HOME/"}"
done

# Repeat the fresh registration on this isolated VM. The process launchd
# already started should keep its PID when asked to start the same job.
job_pid() {
  sudo launchctl print system/dev.pdmux.agent | awk '$1 == "pid" && !seen++ {print $3}'
}
for n in {1..5}; do
  sudo launchctl bootout system "$plist"
  for _ in {1..20}; do
    if ! sudo launchctl print system/dev.pdmux.agent >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
  sudo launchctl bootstrap system "$plist"
  before=$(job_pid)
  rc=0
  sudo launchctl kickstart system/dev.pdmux.agent || rc=$?
  after=$(job_pid)
  echo "Registration $n kickstart exit $rc, PID ${before:-pending} -> ${after:-pending}"
  if [[ $rc != 0 ]]; then status=$rc; fi
  sleep 1
  live=$(job_pid)
  [[ "$live" =~ ^[0-9]+$ ]]
  [[ -z "$before" || "$before" == "$live" ]]
  [[ -z "$after" || "$after" == "$live" ]]
  ps -p "$live" -o uid=,command= | grep -E "^ *$(id -u) +$program run( |$)"
done
exit "$status"
