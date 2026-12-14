#!/usr/bin/env bash
# go vet the agent for every target the release builds.
#
# ⚠ `go vet` SEES ONE GOOS: the machine's. A test file that called syscall.Mkfifo
# vetted clean on Linux and failed for Windows (2026-12-14). The target list is read
# from tools/build-agent-binaries.mjs, the release build itself, so the two cannot
# drift. tools/preflight.sh and CI's agent-binaries job both run this script.
set -euo pipefail

cd "$(dirname "$0")/.."

targets=$(bun tools/build-agent-binaries.mjs --targets)
[ -n "$targets" ] || { echo "the release build lists no targets" >&2; exit 1; }
for target in $targets; do
	echo "  $target"
	(cd agent && GOOS="${target%/*}" GOARCH="${target#*/}" CGO_ENABLED=0 go vet ./...)
done
