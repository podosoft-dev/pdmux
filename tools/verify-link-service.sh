#!/usr/bin/env bash
# Prove the desktop's server link service on THIS machine: install it, restart it in
# place, let a fake server revoke it, and check that a program started through the link
# survives all three and that nothing of the service is left.
#
# It installs a real per-user service (systemd --user on Linux, a LaunchAgent on macOS,
# a start at logon under HKCU on Windows) with a random instance name, against a fake
# server inside the Go test process, and removes it again. No administrator rights.
# Run it on a macOS or Windows machine (or a CI runner with a logged-in user session);
# on Windows, run it from Git Bash with Go on PATH.
#
# Usage:
#   tools/verify-link-service.sh
#
# The test is agent/cmd/pdmux-agent/link_service_test.go (TestLinkServiceLive). It is
# skipped unless PDMUX_LINK_SERVICE_TEST=1, which this script sets.
set -euo pipefail

cd "$(dirname "$0")/../agent"
if ! command -v go >/dev/null 2>&1; then
  echo "verify-link-service: go is not on PATH" >&2
  exit 2
fi
# A test agent must not inherit a tmux client's socket (it would create sessions in
# the caller's tmux server).
unset TMUX
if [ "$(uname -s)" = "Linux" ] && [ -z "${XDG_RUNTIME_DIR:-}" ]; then
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
fi
PDMUX_LINK_SERVICE_TEST=1 exec go test ./cmd/pdmux-agent -run 'TestLinkServiceLive' -count=1 -v
