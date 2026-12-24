package aicli

import (
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// known is what this agent lets a list ask for one CLI.
type known struct {
	command string
	// oldest is the first version that, started by its launcher, was seen to leave itself and a
	// person's own install at the version they have.
	oldest []int
	// address is where the file of one version for one platform is; "" where there is none.
	address func(version, platform string) string
	// args and env are all that its launcher adds, each variable as NAME=value.
	args, env []string
}

// table is the agent's own. ⚠ WHATEVER THE SERVER SAYS: a list can choose a version of these
// and nothing more, so it cannot have another program fetched, another name put before the
// PATH of commands, an argument or a variable added, or left out what keeps a CLI from
// updating itself. The server's table (ai-cli-recipes.ts) has to say the same.
//
// Gemini CLI is not in it: it updates itself, and nothing turns that off for an agent that is
// not root.
var table = map[string]known{
	"claude": {command: "claude", oldest: []int{2, 1, 118}, env: []string{"DISABLE_UPDATES=1"}, address: func(version, platform string) string {
		return "https://downloads.claude.ai/claude-code-releases/" + version + "/" + platform + "/claude"
	}},
	"codex": {command: "codex", oldest: []int{0, 145, 0}, args: []string{"-c", "check_for_update_on_startup=false"}, address: codexAddress},
	"opencode": {command: "opencode", oldest: []int{1, 19, 0}, env: []string{"OPENCODE_DISABLE_AUTOUPDATE=1"}, address: func(version, platform string) string {
		name := "opencode-" + platform
		return "https://registry.npmjs.org/" + name + "/-/" + name + "-" + version + ".tgz"
	}},
}

func codexAddress(version, platform string) string {
	// Its one Linux build runs with either C library.
	target := map[string]string{
		"linux-x64": "x86_64-unknown-linux-musl", "linux-arm64": "aarch64-unknown-linux-musl",
		"darwin-x64": "x86_64-apple-darwin", "darwin-arm64": "aarch64-apple-darwin",
	}[strings.TrimSuffix(platform, "-musl")]
	if target == "" {
		return ""
	}
	return "https://releases.openai.com/codex/releases/" + version + "/codex-package-" + target + ".tar.gz"
}

var (
	// versionShape is also what makes a version a safe name of a folder.
	versionShape = regexp.MustCompile(`^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$`)
	// folderShape is what a folder of a version is called (freeName).
	folderShape = regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(-[0-9a-f]{8}(-[0-9]+)?)?$`)
	digestShape = regexp.MustCompile(`^(sha256:[0-9a-f]{64}|sha512:[0-9a-f]{128})$`)
)

const (
	unpackNone  = "none"
	unpackTarGz = "tar.gz"
)

// allowed says whether the agent does what an item asks, with file for this platform.
func allowed(item protocol.AgentAiCli, file protocol.AgentAiCliFile) bool {
	one, ok := table[item.ProgramID]
	// A script for Node.js, or a file for a variable to name: nothing in the table needs either.
	if !ok || item.Node != nil || item.Command != one.command || !atLeast(item.Version, one.oldest) {
		return false
	}
	if !entryAllowed(item.Entry) {
		return false
	}
	switch item.Unpack {
	case unpackNone:
		if strings.Contains(item.Entry, "/") {
			return false
		}
	case unpackTarGz:
	default:
		return false
	}
	var env []string
	for _, variable := range item.Launcher.Env {
		if variable.File != nil || variable.Value == nil {
			return false
		}
		env = append(env, variable.Name+"="+*variable.Value)
	}
	if !slices.Equal(item.Launcher.Args, one.args) || !slices.Equal(env, one.env) {
		return false
	}
	return digestShape.MatchString(file.Digest) && file.Size > 0 && file.UnpackedSize > 0 &&
		file.URL != "" && file.URL == one.address(item.Version, file.Platform)
}

// atLeast says whether version is three numbers that are not below oldest.
func atLeast(version string, oldest []int) bool {
	parts := versionShape.FindStringSubmatch(version)
	if parts == nil {
		return false
	}
	var numbers []int
	for _, part := range parts[1:] {
		number, _ := strconv.Atoi(part) // six digits at most
		numbers = append(numbers, number)
	}
	return slices.Compare(numbers, oldest) >= 0
}

// entryAllowed says whether a name stays in the folder of its version.
func entryAllowed(entry string) bool {
	return entry != "." && path.Clean(entry) == entry && filepath.IsLocal(entry) && !strings.ContainsAny(entry, "\\\x00\r\n")
}

// machine is what decides which file is this host's.
type machine struct {
	os, arch string
	// musl is a Linux whose C library is musl, avx2 a processor that has it.
	musl, avx2 bool
}

func thisMachine() machine {
	return machine{os: runtime.GOOS, arch: runtime.GOARCH, musl: isMusl(), avx2: hasAVX2()}
}

// platforms are the names of a file for this machine, the best first.
func (m machine) platforms() []string {
	arch := map[string]string{"amd64": "x64", "arm64": "arm64"}[m.arch]
	if arch == "" || m.os != "linux" && m.os != "darwin" {
		return nil
	}
	name, end := m.os+"-"+arch, ""
	if m.os == "linux" && m.musl {
		end = "-musl"
	}
	if m.arch == "amd64" && !m.avx2 {
		return []string{name + "-baseline" + end, name + end}
	}
	return []string{name + end}
}

// fileFor is the file for this machine, false when there is none.
func (m machine) fileFor(files []protocol.AgentAiCliFile) (protocol.AgentAiCliFile, bool) {
	for _, name := range m.platforms() {
		for _, file := range files {
			if file.Platform == name {
				return file, true
			}
		}
	}
	return protocol.AgentAiCliFile{}, false
}
