#!/bin/sh
set -eu
umask 077
# ⚠ THE THREE LINES ABOVE ARE THE CONTRACT, AND umask IS THIRD ON PURPOSE.
# Everything below this point can create a file — the download, the backup copy of
# the previous binary, a directory we had to make — and the first of them must not
# be able to land group- or world-readable on a shared machine. Every path that has
# to be wider than that says so with an explicit chmod, so the default is the safe
# one and each exception is visible in the diff.
#
# ---------------------------------------------------------------------------
# pdmux host agent installer
#
#   curl -fsSL https://<pdmux-origin>/install.sh | sh -s -- --code pdmxe_...
#
# This file is NOT a static asset. The server renders it per request and bakes in
# its own public origin, the agent version it is publishing and the sha256 of every
# artifact (apps/web/src/lib/server/install-script/render.ts). Read it before you
# run it — that is the whole reason the checksums are in the text instead of being
# fetched by it.
#
# WHAT IT DOES, IN ORDER
#   parse flags -> detect os/arch -> pick paths -> find a fetcher and a hasher ->
#   download -> VERIFY sha256 -> stop the agent that runs here, its sessions kept ->
#   place the binary atomically -> `pdmux-agent install` (which is what redeems the
#   enrollment code) -> register and start the service -> `pdmux-agent doctor`.
#
# WHAT IT DELIBERATELY DOES NOT DO
#   * It never redeems the enrollment code itself. The exchange happens inside the
#     agent binary so the LONG-LIVED host token never touches argv, a temp file or
#     an environment variable — it goes HTTPS response -> process -> 0600 config.
#     See agent/internal/cli/enroll.go for the full argument.
#   * It never runs sudo on its own initiative. If a step needs privileges it says
#     which command to re-run, and stops.
#   * It has no way to skip the checksum. An installer whose verification can be
#     turned off is one that will be turned off in somebody's Ansible role.
#   * It never enables shell tracing. The enrollment code is on this script's
#     command line, and `set -x` would put it in every log that captures stderr.
#
# EXIT CODES (a contract — automation branches on these)
#   0  installed and healthy
#   1  write or permission failure
#   2  usage error (bad flag, missing --code on a first install)
#   3  unsupported platform, or a required tool is missing
#   4  download or checksum failure — nothing installed was touched
#   5  the server refused the enrollment code
#   6  the service manager refused to register or start the unit
#   7  installed and running, but `pdmux-agent doctor` reported a problem
#   8  stopping the service would end the sessions or the jobs of this host —
#      nothing was installed and no code was redeemed (see --end-sessions)
# ---------------------------------------------------------------------------

# Baked by the renderer. The origin is the one the request arrived on, validated
# against a strict allowlist first: this text is piped into sh, so a Host header
# that reached this line unchecked would be remote code execution on the next
# operator's machine.
PDMUX_ORIGIN='@@ORIGIN@@'
PDMUX_AGENT_VERSION='@@VERSION@@'

# Names shared with the agent's own installer (agent/internal/cli/install.go).
# Renaming one of these is a breaking change for every host already installed.
BINARY_NAME='pdmux-agent'
UNIT_NAME='pdmux-agent.service'
LAUNCHD_LABEL='dev.pdmux.agent'
SYSTEM_CONFIG='/etc/pdmux/agent.json'
SYSTEM_UNIT='/etc/systemd/system/pdmux-agent.service'
SYSTEM_PLIST='/Library/LaunchDaemons/dev.pdmux.agent.plist'
SERVICE_DROP_IN='50-pdmux-agent.conf'
PROC_DIR='/proc'
SYSTEM_BIN_DIR='/usr/local/bin'
# The accounts whose folders count as root's (see root_only). Root, and nobody else.
TRUSTED_UIDS='0'

EX_WRITE=1
EX_USAGE=2
EX_PLATFORM=3
EX_DOWNLOAD=4
EX_ENROLL=5
EX_SERVICE=6
EX_DOCTOR=7
EX_SESSIONS=8

step() { printf '==> %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf 'install.sh: %s\n' "$*" >&2; }
die() {
  status=$1
  shift
  printf 'install.sh: %s\n' "$*" >&2
  exit "$status"
}

usage() {
  cat <<'EOF'
Install the pdmux host agent.

Usage:
  curl -fsSL <origin>/install.sh | sh -s -- --code pdmxe_XXXXX-XXXXX-XXXXX-XXXXX

Options:
  --code <code>   Enrollment code from the dashboard's "Add host" dialog. Single
                  use, short-lived. May also be given as the PDMUX_CODE
                  environment variable, which keeps it out of `ps` output.
                  Required for a first install; omit it to upgrade in place.
  --server <url>  Server to enrol with. Defaults to the origin that served this
                  script, which is almost always what you want.
  --user          Install a per-user service (systemd --user / LaunchAgent) into
                  your home directory instead of a system one. Needs no root.
  --version <v>   Assert that the agent version being installed is exactly <v>.
                  This installer carries the checksums for ONE version; if the
                  server has moved on, this fails loudly instead of quietly
                  installing something a pinned deployment did not ask for.
  --bin-dir <d>   Directory to install the binary into. Defaults to /usr/local/bin
                  for a system install and ~/.local/bin for --user. On an upgrade
                  the default is whatever path the installed service actually
                  starts.
  --no-service    Write the files but do not register or start a service. One that
                  runs here already goes on, with the new agent.
  --no-hooks      The agent installs no AI CLI hooks by itself on this host. Without
                  this it adds its own folder to Claude Code's skills and a plugin to
                  opencode, changes no settings of yours, and says so once.
  --end-sessions  Go on although stopping the service ends the sessions that are open and
                  the jobs that run on this host, with the programs in them. The script keeps them where it
                  can. Where it cannot, it installs nothing without this and exits 8.
  --dry-run       Download and verify, print what would be done, change nothing.
                  Never contacts the enrollment endpoint, so the code stays unspent.
  --help          This text.

Exit codes: 0 ok · 1 write/permission · 2 usage · 3 unsupported platform or
missing tool · 4 download/checksum · 5 enrollment refused · 6 service
registration · 7 running but doctor failed · 8 open sessions would end.
EOF
  printf '\nThis copy was generated by %s and installs pdmux-agent %s.\n' \
    "$PDMUX_ORIGIN" "$PDMUX_AGENT_VERSION"
}

# ---------------------------------------------------------------------------
# Published artifacts. The renderer replaces the body of this fence with one arm
# per target from the release manifest; what is between the markers below is a
# placeholder that exists so this file stays valid `sh` and shellcheck-able on its
# own. The hashes are the ONLY thing that decides whether a download is executed.
# ---------------------------------------------------------------------------
# pdmux:artifacts:begin
resolve_artifact() {
  case "$1" in
    linux-amd64)
      artifact_path='/agent/0.0.0/pdmux-agent-linux-amd64'
      artifact_sha256='0000000000000000000000000000000000000000000000000000000000000000'
      ;;
    *)
      return 1
      ;;
  esac
}
# pdmux:artifacts:end

# ---------------------------------------------------------------------------
# Flags
# ---------------------------------------------------------------------------
# PDMUX_CODE is read from the environment first so an operator can keep the code
# out of their shell history and out of `ps`, which shows every argv on the box.
code="${PDMUX_CODE:-}"
server="$PDMUX_ORIGIN"
want_version=''
bin_dir=''
user_install=0
with_service=1
with_hooks=1
end_sessions=0
dry_run=0

need_value() {
  # $1 = flag name, $2 = how many arguments are left after it
  if [ "$2" -lt 1 ]; then
    die "$EX_USAGE" "$1 needs a value"
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --code) shift; need_value --code "$#"; code=$1 ;;
    --code=*) code=${1#--code=} ;;
    --server) shift; need_value --server "$#"; server=$1 ;;
    --server=*) server=${1#--server=} ;;
    --version) shift; need_value --version "$#"; want_version=$1 ;;
    --version=*) want_version=${1#--version=} ;;
    --bin-dir) shift; need_value --bin-dir "$#"; bin_dir=$1 ;;
    --bin-dir=*) bin_dir=${1#--bin-dir=} ;;
    --user) user_install=1 ;;
    --no-service) with_service=0 ;;
    --no-hooks) with_hooks=0 ;;
    --end-sessions) end_sessions=1 ;;
    --dry-run) dry_run=1 ;;
    -h|--help) usage; exit 0 ;;
    # Refused, never ignored. A typo in an automation role (`--user-install`) that
    # silently installed a SYSTEM service would be discovered by the next person
    # to wonder why the agent runs as root.
    *) printf 'install.sh: unknown argument: %s\n\n' "$1" >&2; usage >&2; exit "$EX_USAGE" ;;
  esac
  shift
done

# The code is a credential, so it is dropped from the environment as soon as it has
# been read: everything this script starts from here on inherits that environment,
# and the agent is a long-lived daemon whose /proc/<pid>/environ would otherwise
# carry it for as long as the process lives.
unset PDMUX_CODE || true

# ---------------------------------------------------------------------------
# Platform
# ---------------------------------------------------------------------------
uname_s=$(uname -s 2>/dev/null || printf 'unknown')
uname_m=$(uname -m 2>/dev/null || printf 'unknown')

case "$uname_s" in
  Linux) os='linux' ;;
  Darwin) os='darwin' ;;
  # Refused rather than approximated. Guessing a target here produces a download
  # that cannot execute, or worse, one that can and is wrong.
  *) die "$EX_PLATFORM" "unsupported operating system: uname -s said '$uname_s' (this installer publishes linux and darwin builds only)" ;;
esac

case "$uname_m" in
  x86_64|amd64) arch='amd64' ;;
  aarch64|arm64) arch='arm64' ;;
  *) die "$EX_PLATFORM" "unsupported CPU architecture: uname -m said '$uname_m' (this installer publishes amd64 and arm64 builds only)" ;;
esac

artifact_path=''
artifact_sha256=''
if ! resolve_artifact "$os-$arch"; then
  die "$EX_PLATFORM" "no pdmux-agent $PDMUX_AGENT_VERSION build is published for $os-$arch"
fi

if [ -n "$want_version" ] && [ "$want_version" != "$PDMUX_AGENT_VERSION" ]; then
  # This installer carries the checksums for exactly one version, and there is no
  # way to fetch another one and still verify it against something this file
  # states. Failing is the honest answer: a deployment that pinned a version has
  # to know the server no longer publishes it.
  die "$EX_PLATFORM" "asked for pdmux-agent $want_version, but $PDMUX_ORIGIN is publishing $PDMUX_AGENT_VERSION"
fi

# ---------------------------------------------------------------------------
# Tools. Each of these is checked BEFORE anything is written, so a machine that
# cannot complete the install fails while it is still untouched.
# ---------------------------------------------------------------------------
if command -v curl >/dev/null 2>&1; then
  fetcher='curl'
elif command -v wget >/dev/null 2>&1; then
  fetcher='wget'
else
  die "$EX_PLATFORM" "need curl or wget to download the agent, and found neither"
fi

if command -v sha256sum >/dev/null 2>&1; then
  hasher='sha256sum'
elif command -v shasum >/dev/null 2>&1; then
  hasher='shasum'
elif command -v openssl >/dev/null 2>&1; then
  hasher='openssl'
else
  # No silent fallback to "install it anyway". An unverified binary from the
  # network is the one thing this script exists to prevent.
  die "$EX_PLATFORM" "need sha256sum, shasum or openssl to verify the download, and found none of them"
fi

service_manager='none'
if [ "$os" = 'linux' ] && command -v systemctl >/dev/null 2>&1; then
  service_manager='systemd'
elif [ "$os" = 'darwin' ] && command -v launchctl >/dev/null 2>&1; then
  service_manager='launchd'
fi
if [ "$with_service" -eq 1 ] && [ "$service_manager" = 'none' ]; then
  die "$EX_PLATFORM" "found no systemd or launchd on this host; re-run with --no-service and start '$BINARY_NAME run' under whatever supervises services here"
fi

# ---------------------------------------------------------------------------
# Privileges and credentials
# ---------------------------------------------------------------------------
if [ "$user_install" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
  # We do not reach for sudo ourselves: re-running the pipeline under sudo is the
  # operator's decision, and reconstructing their command line for them would mean
  # printing the enrollment code back at them.
  die "$EX_WRITE" "a system install needs root — re-run the same command with 'sudo sh' instead of 'sh', or pass --user for a per-user service"
fi

if [ "$user_install" -eq 1 ]; then
  home_dir="${HOME:-}"
  if [ -z "$home_dir" ]; then
    die "$EX_WRITE" "--user needs HOME to be set"
  fi
  config_path="$home_dir/.config/pdmux/agent.json"
  unit_path="$home_dir/.config/systemd/user/$UNIT_NAME"
  plist_path="$home_dir/Library/LaunchAgents/$LAUNCHD_LABEL.plist"
  launchd_domain="gui/$(id -u)"
  default_bin_dir="$home_dir/.local/bin"
else
  config_path="$SYSTEM_CONFIG"
  unit_path="$SYSTEM_UNIT"
  plist_path="$SYSTEM_PLIST"
  launchd_domain='system'
  default_bin_dir="$SYSTEM_BIN_DIR"
fi

upgrade=0
if [ -f "$config_path" ]; then
  upgrade=1
fi

if [ -z "$code" ] && [ "$upgrade" -eq 0 ]; then
  die "$EX_USAGE" "--code is required for a first install (get one from the dashboard's 'Add host' dialog, or set PDMUX_CODE)"
fi
if [ -z "$code" ] && [ "$with_hooks" -eq 0 ]; then
  # An upgrade keeps the configuration it finds, so the switch would be dropped in silence.
  die "$EX_USAGE" "--no-hooks goes with --code. On a host that is already installed, put \"hooks\": false in $config_path (or run '$BINARY_NAME hooks uninstall') before you upgrade"
fi

# ---------------------------------------------------------------------------
# Where the binary goes.
#
# On an upgrade the destination is whatever the INSTALLED SERVICE actually starts,
# not the default directory. The agent's own installer relocates the binary when
# the directory it was run from is not writable by the service user (it has to be,
# or a future self-update cannot replace the file) — so on such a host the unit
# starts /opt/pdmux/bin/pdmux-agent while /usr/local/bin/pdmux-agent also exists.
# Replacing the default path there would report a successful upgrade and leave the
# old binary running, which is the quietest possible way to fail.
# ---------------------------------------------------------------------------
installed_exec=''
if [ "$service_manager" = 'systemd' ] && [ -f "$unit_path" ]; then
  installed_exec=$(sed -n 's/^ExecStart=\([^ ][^ ]*\).*/\1/p' "$unit_path" 2>/dev/null | head -n 1)
elif [ "$service_manager" = 'launchd' ] && [ -f "$plist_path" ]; then
  installed_exec=$(sed -n 's|.*<string>\(/[^<]*/pdmux-agent\)</string>.*|\1|p' "$plist_path" 2>/dev/null | head -n 1)
fi
case "$installed_exec" in
  /*) ;;
  # Anything that is not an absolute path is a unit we did not write or could not
  # parse; fall back rather than act on a guess.
  *) installed_exec='' ;;
esac

if [ -n "$bin_dir" ]; then
  target="$bin_dir/$BINARY_NAME"
elif [ -n "$installed_exec" ]; then
  target="$installed_exec"
else
  target="$default_bin_dir/$BINARY_NAME"
fi
install_dir=$(dirname "$target")

if [ ! -d "$install_dir" ]; then
  if [ "$dry_run" -eq 0 ]; then
    # umask 077 would leave a fresh bin directory unreadable to everyone else,
    # which for /usr/local/bin is not a security improvement but a broken PATH.
    # That holds for every folder `mkdir -p` makes on the way (a missing /usr/local
    # was left 0700), so it runs under 022 in a subshell: what it creates is 0755,
    # and a folder that was there keeps its mode.
    (umask 022 && mkdir -p "$install_dir") || die "$EX_WRITE" "cannot create $install_dir"
    chmod 755 "$install_dir" || die "$EX_WRITE" "cannot chmod $install_dir"
  fi
elif [ ! -w "$install_dir" ]; then
  die "$EX_WRITE" "$install_dir is not writable by this account"
fi

# ---------------------------------------------------------------------------
# Whose folder that is.
#
# The agent's installer puts the binary where the service's account can replace it,
# so on an upgrade run as root `target` is usually in a folder another account can
# change. Root runs nothing from there and writes nothing there by name: the file at
# that path, or a link put in its place, is that account's choice. Root keeps its
# own copy in a folder only root can change, checks it and runs `--version`,
# `install` and `doctor` from it, and gives the service its copy by one rename from
# a folder of root's beside the service's.
#
# A first install and a --user install go on as before: the first put the binary
# where this script chose, and the second runs as the account that owns it.
# ---------------------------------------------------------------------------

# True when $1 and every folder above it belong to a trusted account and no other
# account can rename, add or remove what is in them. A sticky folder (/tmp) counts:
# only the owner of an entry may rename it there, and the next one up is checked too.
root_only() {
  ro_dir=$(cd -P "$1" 2>/dev/null && pwd -P) || return 1
  while :; do
    ro_info=$(ls -ldn "$ro_dir" 2>/dev/null) || return 1
    ro_mode=${ro_info%% *}
    ro_uid=$(printf '%s\n' "$ro_info" | awk '{ print $3 }')
    case " $TRUSTED_UIDS " in
      *" $ro_uid "*) ;;
      *) return 1 ;;
    esac
    case "$ro_mode" in
      d????????[tT]*) ;;
      d????w*|d???????w*) return 1 ;;
      d*) ;;
      *) return 1 ;;
    esac
    if [ "$ro_dir" = '/' ]; then
      return 0
    fi
    ro_dir=$(dirname "$ro_dir")
  done
}

guarded=0
root_copy="$target"
download_dir="$install_dir"
stage_dir=''
if [ "$user_install" -eq 0 ] && { [ "$upgrade" -eq 1 ] || [ -n "$installed_exec" ]; } && ! root_only "$install_dir"; then
  guarded=1
  root_dir="$default_bin_dir"
  if [ ! -d "$root_dir" ] && [ "$dry_run" -eq 0 ]; then
    (umask 022 && mkdir -p "$root_dir") || die "$EX_WRITE" "cannot create $root_dir"
    chmod 755 "$root_dir" || die "$EX_WRITE" "cannot chmod $root_dir"
  fi
  if ! root_only "$root_dir"; then
    die "$EX_WRITE" "$install_dir can be changed by an account other than root, and so can $root_dir, so there is no folder to run the new $BINARY_NAME from as root. Make $root_dir and the folders above it root's and not writable by group or others, then run the same command again — nothing was installed"
  fi
  stage_parent=$(dirname "$install_dir")
  if ! root_only "$stage_parent"; then
    die "$EX_WRITE" "$install_dir can be changed by an account other than root, and so can $stage_parent, so the new $BINARY_NAME cannot be put in place from a folder of root's. Make $stage_parent and the folders above it root's and not writable by group or others, then run the same command again — nothing was installed"
  fi
  root_copy="$root_dir/$BINARY_NAME"
  download_dir="$root_dir"
  stage_dir="$stage_parent/.$BINARY_NAME.$$.stage"
fi

# ---------------------------------------------------------------------------
# Download and verify
# ---------------------------------------------------------------------------
tmp_file=''
# 1 from the moment this script stopped a running agent until it started one again.
stopped=0
enrolled=0
running=0
backup=''
staged=0
cleanup() {
  # Only ever holds the not-yet-verified download; it is cleared the moment that
  # file becomes the installed binary, so this can never remove a working agent.
  if [ -n "$tmp_file" ]; then
    rm -f "$tmp_file"
  fi
  # Root's own folder beside the service's: nobody else can have put anything in it.
  if [ -n "$stage_dir" ] && [ "$staged" -eq 1 ]; then
    rm -rf "$stage_dir"
  fi
  if [ "$stopped" -eq 1 ]; then
    stopped=0
    service_restore
  fi
  return 0
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

fetch_to() {
  # $1 = url, $2 = destination path
  case "$fetcher" in
    # -L is fine on this GET: a redirect can only change WHICH bytes arrive, and
    # the sha256 below decides whether those bytes are ever executed. (The rule it
    # looks like it breaks — never follow redirects on a POST — applies to the
    # enrollment exchange, which is inside the agent binary, not here: curl
    # re-sends the body on a 307/308 and would replay the code at another host.)
    curl) curl -fsSL -o "$2" "$1" ;;
    wget) wget -q -O "$2" "$1" ;;
  esac
}

sha256_of() {
  case "$hasher" in
    sha256sum) sha256sum "$1" | awk '{ print $1 }' ;;
    shasum) shasum -a 256 "$1" | awk '{ print $1 }' ;;
    # `SHA2-256(file)= <hex>` on openssl 3, `SHA256(file)= <hex>` before it.
    openssl) openssl dgst -sha256 "$1" | awk '{ print $NF }' ;;
  esac
}

url="$server$artifact_path"
# The download lands in the DESTINATION directory, not /tmp: the final step is a
# rename, and rename only works within one filesystem. It is also what makes the
# replacement atomic and safe against ETXTBSY — the running agent keeps the old
# inode, and no reader ever sees a half-written executable. On a guarded upgrade
# (above) that directory is root's own, and the rename makes root's copy.
tmp_file="$download_dir/.$BINARY_NAME.$$.download"

step "Downloading $BINARY_NAME $PDMUX_AGENT_VERSION ($os-$arch)"
note "$url"
if ! fetch_to "$url" "$tmp_file"; then
  die "$EX_DOWNLOAD" "download failed: $url"
fi
if [ ! -s "$tmp_file" ]; then
  die "$EX_DOWNLOAD" "download produced an empty file: $url"
fi

actual_sha256=$(sha256_of "$tmp_file")
if [ "$actual_sha256" != "$artifact_sha256" ]; then
  # Nothing that is already installed has been touched at this point, and nothing
  # will be: a corrupt or tampered download must never be able to take down a
  # healthy agent. The temp file goes with the trap.
  die "$EX_DOWNLOAD" "checksum mismatch for $url (expected $artifact_sha256, got $actual_sha256) — nothing was installed"
fi
step "Verified sha256 $artifact_sha256"

chmod 755 "$tmp_file" || die "$EX_WRITE" "cannot chmod $tmp_file"

if [ "$dry_run" -eq 1 ]; then
  step "Dry run — stopping here. Nothing was installed and no code was redeemed."
  note "binary       $target"
  note "config       $config_path"
  if [ "$service_manager" = 'launchd' ]; then
    note "service      $plist_path ($launchd_domain/$LAUNCHD_LABEL)"
  elif [ "$service_manager" = 'systemd' ]; then
    note "service      $unit_path"
  else
    note "service      not registered (--no-service)"
  fi
  if [ "$upgrade" -eq 1 ] && [ -n "$code" ]; then
    note "mode         install again (the code would be redeemed for a new token; the other settings in the configuration are kept)"
  elif [ "$upgrade" -eq 1 ]; then
    note "mode         upgrade in place (existing configuration is kept)"
  else
    note "mode         first install (the enrollment code would be redeemed by '$BINARY_NAME install')"
  fi
  if [ "$with_hooks" -eq 0 ]; then
    note "AI CLI hooks not installed by the agent (--no-hooks)"
  fi
  exit 0
fi

# ---------------------------------------------------------------------------
# Stop, replace, prove the new binary runs
# ---------------------------------------------------------------------------
systemctl_run() {
  if [ "$user_install" -eq 1 ]; then
    systemctl --user "$@"
  else
    systemctl "$@"
  fi
}

# ---------------------------------------------------------------------------
# The sessions that are open on this host. What a terminal runs is in the service's cgroup,
# and a unit without KillMode=process (one written before agent 0.1.26) ends all of it when
# the service stops. The agent puts that right when it starts and before it updates itself
# (agent/internal/cli/service_repair.go), both too late for the stop below. So this does it
# first: the same file, the same text, by the same rules. A value somebody wrote wins, and
# so does "serviceRepair" in the agent's configuration.
#
# ⚠ NOTHING HERE MAY READ STANDARD INPUT. It is the rest of this script.
# ---------------------------------------------------------------------------
unit_read() {
  unit_state=$(systemctl_run show "$UNIT_NAME" -p FragmentPath -p DropInPaths \
    -p ControlGroup -p OOMPolicy -p KillMode 2>/dev/null) || unit_state=''
}

# What systemd has in force for $1; empty for a setting this systemd does not know.
unit_value() {
  printf '%s\n' "$unit_state" | sed -n "s/^$1=//p"
}

unit_keeps_sessions() {
  case "$(unit_value KillMode)" in
    process|none) return 0 ;;
    *) return 1 ;;
  esac
}

# The drop-in with the settings $@. The agent takes a file with any other text for
# somebody's own, so this is its text to the byte.
drop_in_text() {
  cat <<'EOF'
# Written by pdmux-agent, so that a program that runs out of memory (OOMPolicy) or a restart
# of the agent (KillMode) does not end the terminals of this host.
# For another value, run "systemctl edit" on this service. To have the agent leave the service
# alone, put "serviceRepair": false in its config file and delete this file.
[Service]
EOF
  printf '%s\n' "$@"
}

drop_in_is_ours() {
  if [ ! -f "$drop_in" ] || [ -L "$drop_in" ]; then
    return 1
  fi
  found=$(cat "$drop_in" && printf x) || return 1
  for settings in 'OOMPolicy=continue KillMode=process' 'OOMPolicy=continue' 'KillMode=process'; do
    # shellcheck disable=SC2086 # two settings are two words
    if [ "$found" = "$(drop_in_text $settings && printf x)" ]; then
      return 0
    fi
  done
  return 1
}

write_drop_in() {
  (
    umask 022
    mkdir -p "$unit_path.d" && drop_in_text "$@" >"$drop_in.new" && mv -f "$drop_in.new" "$drop_in"
  ) || {
    rm -f "$drop_in.new"
    return 1
  }
}

# `=value` of the last line that sets $1 in [Service] of the files after it, or nothing.
written_value() {
  wanted_key="$1"
  shift
  awk -v key="$wanted_key" '
    FNR == 1 { section = ""; more = 0 }
    { line = $0; gsub(/^[ \t\r]+|[ \t\r]+$/, "", line) }
    line == "" || line ~ /^[#;]/ { next }
    { rest = more; more = (line ~ /\\$/) }
    rest { next }
    line ~ /^\[/ { section = line; next }
    section == "[Service]" && (at = index(line, "=")) {
      name = substr(line, 1, at - 1)
      text = substr(line, at + 1)
      sub(/[ \t]+$/, "", name)
      sub(/^[ \t]+/, "", text)
      if (name == key) value = "=" text
    }
    END { print value }
  ' "$@" </dev/null
}

# Sees to it that a stop of the service leaves the sessions. `why` is the reason when it
# would not, and empty when it does.
keep_sessions() {
  why=''
  unit_read
  if unit_keeps_sessions; then
    return 0
  fi
  config_text=$(tr -d ' \t\r\n' 2>/dev/null <"$config_path") || config_text=''
  case "$config_text" in
    *'"serviceRepair":true'*) ;;
    *'"serviceRepair":'*)
      why="\"serviceRepair\" in $config_path says to leave the service alone"
      return 0
      ;;
  esac

  # The files of the unit that are somebody's: all but ours.
  drop_in="$unit_path.d/$SERVICE_DROP_IN"
  ours=0
  if drop_in_is_ours; then
    ours=1
  fi
  set --
  for file in $(unit_value FragmentPath) $(unit_value DropInPaths); do
    if [ "$file" = "$drop_in" ] && [ "$ours" -eq 1 ]; then
      continue
    fi
    if [ ! -r "$file" ]; then
      why="$file, a file of the service, cannot be read"
      return 0
    fi
    set -- ${1+"$@"} "$file"
  done
  if [ $# -eq 0 ]; then
    why="the settings of the service cannot be read"
    return 0
  fi

  chosen=$(written_value KillMode "$@")
  case "$chosen" in
    '')
      if [ "$ours" -eq 1 ] || { [ ! -e "$drop_in" ] && [ ! -L "$drop_in" ]; }; then
        # OOMPolicy goes with it: the agent adds it when it starts, where it may.
        if [ -n "$(unit_value OOMPolicy)" ] && [ -z "$(written_value OOMPolicy "$@")" ]; then
          set -- OOMPolicy=continue KillMode=process
        else
          set -- KillMode=process
        fi
        if ! write_drop_in "$@"; then
          why="$drop_in cannot be written"
          return 0
        fi
        step "Gave $UNIT_NAME KillMode=process, so that a stop leaves the sessions that are open here"
        note "$drop_in"
      fi
      ;;
    =process|=none) ;;
    *)
      why="KillMode$chosen is written in a file of the service"
      return 0
      ;;
  esac
  if ! systemctl_run daemon-reload; then
    why="systemctl daemon-reload failed"
    return 0
  fi
  unit_read
  if ! unit_keeps_sessions; then
    why="KillMode=$(unit_value KillMode) is still in force for it"
  fi
}

# Whether a stop of the service has a session to end: a tmux server, or a session engine
# that runs a program, in its cgroup, or a detached job (openIn in agent/internal/cli/update_guard.go).
# `open` names what was found.
sessions_open() {
  open='the sessions that are open'
  jobs_run=0
  group=$(unit_value ControlGroup)
  members=' '
  parents=' '
  engines=''
  clients=''
  inside=$(grep -lsF -- "${group:-/$UNIT_NAME}" "$PROC_DIR"/[0-9]*/cgroup </dev/null) || true
  for file in $inside; do
    process=${file%/cgroup}
    # `4100 (tmux: server) S 1 ...`. A name may hold anything, so its end is the last one.
    stat=$(cat "$process/stat" 2>/dev/null) || continue
    name=${stat#*\(}
    name=${name%)*}
    stat=${stat##*) }
    parent=${stat#* }
    parent=${parent%% *}
    process=${process##*/}
    if [ "${stat%% *}" = 'Z' ]; then
      continue
    fi
    members="$members$process "
    parents="$parents$parent "
    case "$name" in
      'tmux: server'*) return 0 ;;
      tmux) clients="$clients $parent" ;;
    esac
    case "$(tr '\000' ' ' 2>/dev/null <"$PROC_DIR/$process/cmdline")" in
      *' session serve '*) engines="$engines $process" ;;
      # `<agent> job <folder>` beside each job; the folder's name is the job's id.
      *' job /'*-????-????-????-????????????' '*) jobs_run=1 ;;
    esac
  done
  for process in $engines; do
    case "$parents" in *" $process "*) return 0 ;; esac
  done
  # An old tmux has one name for both. The agent starts a client; a server has left it.
  for process in $clients; do
    case "$members" in *" $process "*) ;; *) return 0 ;; esac
  done
  open='the jobs that run'
  [ "$jobs_run" -eq 1 ]
}

# Asked before the service is stopped, when nothing is installed yet. A script that comes out
# of a pipe has no terminal to ask on, so the answer is an option.
sessions_or_stop() {
  keep_sessions
  if [ -z "$why" ] || ! sessions_open; then
    return 0
  fi
  if [ "$end_sessions" -eq 1 ]; then
    warn "--end-sessions: $open on this host end now, with the programs in them ($why)"
    return 0
  fi
  warn "stopping $UNIT_NAME would end $open on this host, with the programs in them: $why"
  warn "to keep them, give the service KillMode=process (systemctl$([ "$user_install" -eq 0 ] || printf ' --user') edit $UNIT_NAME) and run the same command again"
  warn "to end them, run the same command again with --end-sessions (after 'sh -s --')"
  die "$EX_SESSIONS" "nothing was installed and no code was used; the agent goes on as it was"
}

service_stop() {
  case "$service_manager" in
    systemd)
      if systemctl_run is-active --quiet "$UNIT_NAME" 2>/dev/null; then
        sessions_or_stop
        step "Stopping $UNIT_NAME"
        if ! systemctl_run stop "$UNIT_NAME"; then
          # Not fatal: the rename below replaces the directory entry rather than
          # writing into a busy file, so an agent we failed to stop keeps running
          # the old inode and is picked up by the restart at the end.
          warn "could not stop $UNIT_NAME; continuing (the replacement is atomic)"
        else
          stopped=1
        fi
      fi
      ;;
    launchd)
      if launchctl print "$launchd_domain/$LAUNCHD_LABEL" >/dev/null 2>&1; then
        step "Stopping $LAUNCHD_LABEL"
        if ! launchctl bootout "$launchd_domain/$LAUNCHD_LABEL" >/dev/null 2>&1; then
          warn "could not bootout $LAUNCHD_LABEL; continuing (the replacement is atomic)"
        else
          stopped=1
        fi
      fi
      ;;
  esac
}

# Starts the service that service_stop stopped, as it is registered. Names it and
# the command that does the same by hand.
service_start() {
  case "$service_manager" in
    systemd)
      service_name="$UNIT_NAME"
      start_command="systemctl$([ "$user_install" -eq 0 ] || printf ' --user') start $UNIT_NAME"
      systemctl_run start "$UNIT_NAME"
      ;;
    launchd)
      service_name="$LAUNCHD_LABEL"
      start_command="launchctl bootstrap $launchd_domain $plist_path"
      launchctl bootstrap "$launchd_domain" "$plist_path" >/dev/null 2>&1
      ;;
  esac
}

# The agent that ran here is running again after a failure. Without this a refused
# code, the everyday failure, took a host that worked offline until somebody came
# to it. Until the new enrollment holds, that is the previous binary; after it the
# configuration is the new one's, and the new binary reads it.
service_restore() {
  if [ "$enrolled" -eq 0 ] && [ -n "$backup" ] && [ -f "$backup" ]; then
    if mv -f "$backup" "$target"; then
      warn "put the previous $BINARY_NAME back"
    else
      warn "could not put $backup back as $target"
    fi
  fi
  if service_start; then
    warn "the installation did not finish; $service_name, which ran before, was started again"
  else
    warn "the installation did not finish and $service_name, which ran before, could not be started again; start it with: $start_command"
  fi
}

# The new binary runs, from a folder of root's, before anything that works is stopped.
# Then it is root's copy, and the copy for the service waits beside the service's folder
# (on its filesystem, so that putting it in place is one rename) with the owner of that
# folder, as the agent's installer leaves it, so that a self-update can replace it.
if [ "$guarded" -eq 1 ]; then
  if ! "$tmp_file" --version >/dev/null 2>&1; then
    die "$EX_WRITE" "the downloaded binary did not run on this host ('$BINARY_NAME --version' failed) — nothing was installed"
  fi
  step "Installing $root_copy"
  if ! mv -f "$tmp_file" "$root_copy"; then
    die "$EX_WRITE" "cannot install $root_copy"
  fi
  tmp_file=''
  rm -rf "$stage_dir" || die "$EX_WRITE" "cannot remove $stage_dir"
  (umask 077 && mkdir "$stage_dir") || die "$EX_WRITE" "cannot create $stage_dir"
  staged=1
  # shellcheck disable=SC2012 # one known folder, numeric ids; stat and find -printf differ between GNU and BSD
  service_owner=$(ls -ldn "$install_dir" | awk '{ print $3 ":" $4 }')
  if ! cp "$root_copy" "$stage_dir/$BINARY_NAME" || ! chmod 755 "$stage_dir/$BINARY_NAME" \
    || ! chown "$service_owner" "$stage_dir/$BINARY_NAME"; then
    die "$EX_WRITE" "cannot prepare the copy for $target in $stage_dir — nothing was installed"
  fi
  # A rename cannot cross a filesystem; a move that copies instead writes by name.
  mount_of() { df -P "$1" 2>/dev/null | awk 'NR == 2 { $2 = $3 = $4 = $5 = ""; print }'; }
  if [ -z "$(mount_of "$stage_dir")" ] || [ "$(mount_of "$stage_dir")" != "$(mount_of "$install_dir")" ]; then
    die "$EX_WRITE" "$install_dir is on another filesystem than $stage_parent, so $target cannot be replaced by a rename — nothing was installed"
  fi
  if [ -e "$target" ] || [ -L "$target" ]; then
    service_stop
  fi
elif [ -e "$target" ]; then
  service_stop
  backup="$target.bak"
  # A copy, not a move: if anything below fails, the file the service starts is
  # still there and still works.
  if ! cp -p "$target" "$backup"; then
    backup=''
    die "$EX_WRITE" "cannot back up $target to $backup"
  fi
  step "Kept the previous binary as $backup"
fi

if [ "$guarded" -eq 0 ]; then
  step "Installing $target"
  if ! mv -f "$tmp_file" "$target"; then
    die "$EX_WRITE" "cannot install $target"
  fi
  tmp_file=''

  if ! "$target" --version >/dev/null 2>&1; then
    if [ -n "$backup" ]; then
      mv -f "$backup" "$target" || true
      backup=''
      warn "restored the previous binary"
    else
      rm -f "$target" || true
    fi
    die "$EX_WRITE" "the downloaded binary did not run on this host ('$target --version' failed)"
  fi
fi

# ---------------------------------------------------------------------------
# Enrol. The binary does the exchange; this script never sees the host token, and
# the code is passed to exactly one process and never written anywhere.
# ---------------------------------------------------------------------------
if [ -n "$code" ]; then
  step "Enrolling with $server"
  install_status=0
  set --
  if [ "$user_install" -eq 1 ]; then
    set -- --user
  fi
  if [ "$with_hooks" -eq 0 ]; then
    set -- ${1+"$@"} --no-hooks
  fi
  "$root_copy" install --server "$server" ${1+"$@"} --code "$code" || install_status=$?
  case "$install_status" in
    0) ;;
    1) die "$EX_WRITE" "'$BINARY_NAME install' could not write its configuration (see above)" ;;
    2) die "$EX_USAGE" "'$BINARY_NAME install' refused (see above)" ;;
    3) die "$EX_ENROLL" "the server rejected the enrollment code — codes are single use and expire, so get a fresh one from the dashboard" ;;
    4) die "$EX_ENROLL" "the host this code belongs to is disabled; the code was NOT spent — enable the host in the dashboard and re-run this command unchanged" ;;
    5) die "$EX_ENROLL" "the server is rate limiting enrollment; wait a few minutes and re-run (retrying sooner only extends the block)" ;;
    *) die "$EX_ENROLL" "'$BINARY_NAME install' failed with status $install_status (see above)" ;;
  esac
  enrolled=1
else
  step "Keeping the existing configuration at $config_path"
fi

# The service's copy, by one rename that replaces whatever has the name — a link
# included — and never moves the file into a folder a link there points to.
if [ "$guarded" -eq 1 ]; then
  step "Installing $target"
  case "$os" in
    darwin) set -- -h ;;
    *) set -- -T ;;
  esac
  if ! mv -f "$@" "$stage_dir/$BINARY_NAME" "$target"; then
    die "$EX_WRITE" "cannot install $target"
  fi
fi

# ---------------------------------------------------------------------------
# Register and start
# ---------------------------------------------------------------------------
if [ "$with_service" -eq 1 ]; then
  case "$service_manager" in
    systemd)
      step "Registering $UNIT_NAME"
      if ! systemctl_run daemon-reload; then
        die "$EX_SERVICE" "systemctl daemon-reload failed"
      fi
      if ! systemctl_run enable --now "$UNIT_NAME"; then
        die "$EX_SERVICE" "systemctl enable --now $UNIT_NAME failed"
      fi
      stopped=0
      running=1
      ;;
    launchd)
      step "Registering $LAUNCHD_LABEL"
      # RunAtLoad may have started this very binary during bootstrap. A plain
      # kickstart leaves that process alone and starts it if needed.
      set -- "$launchd_domain/$LAUNCHD_LABEL"
      if ! launchctl bootstrap "$launchd_domain" "$plist_path" >/dev/null 2>&1; then
        # A job that survived bootout can still be running the old binary.
        note "already registered; restarting it"
        set -- -k "$@"
      fi
      if ! launchctl kickstart "$@" >/dev/null 2>&1; then
        die "$EX_SERVICE" "launchctl kickstart $launchd_domain/$LAUNCHD_LABEL failed"
      fi
      stopped=0
      running=1
      ;;
  esac
else
  note "Skipped service registration (--no-service)"
  # Nothing is registered and nothing new is started: whoever supervises the agent
  # here does that. A service this script stopped ran before, and goes on.
  if [ "$stopped" -eq 1 ]; then
    stopped=0
    if ! service_start; then
      die "$EX_SERVICE" "$BINARY_NAME is installed, and $service_name, which ran before, could not be started again; start it with: $start_command"
    fi
    running=1
    step "Started $service_name again"
  fi
fi

# ---------------------------------------------------------------------------
# Prove it works. `doctor` checks configuration, tooling, PTY and a real
# handshake with the server — an install that reports success without this has
# only proved that files were written. Its handshake leaves the connection of the
# agent that was just started alone.
# ---------------------------------------------------------------------------
step "Checking the installation"
if ! "$root_copy" doctor; then
  if [ "$running" -eq 1 ]; then
    die "$EX_DOCTOR" "$BINARY_NAME is installed and the service was started, but 'doctor' reported a problem (above)"
  fi
  die "$EX_DOCTOR" "$BINARY_NAME is installed, but 'doctor' reported a problem (above)"
fi

if [ "$running" -eq 1 ]; then
  step "pdmux-agent $PDMUX_AGENT_VERSION is installed and connected."
  note "This host should now appear on $PDMUX_ORIGIN"
else
  # Nothing was started, so the host is offline until somebody starts it.
  step "pdmux-agent $PDMUX_AGENT_VERSION is installed and not running yet."
  user_flag=''
  [ "$user_install" -eq 0 ] || user_flag=' --user'
  if [ "$service_manager" = 'systemd' ] && [ -f "$unit_path" ]; then
    note "Start it with: systemctl$user_flag daemon-reload && systemctl$user_flag enable --now $UNIT_NAME"
  elif [ "$service_manager" = 'launchd' ] && [ -f "$plist_path" ]; then
    note "Start it with: launchctl bootstrap $launchd_domain $plist_path"
  else
    note "Start it under what supervises services here: $target run --config $config_path"
  fi
  note "This host appears on $PDMUX_ORIGIN when it runs"
fi
