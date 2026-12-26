package cli

import (
	"context"
	"crypto/sha256"
	"fmt"
	"html"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/activity"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// A system install leaves the file it ran from on the PATH and has the service start a
// copy elsewhere, and an update replaces only that copy (placeExec). So on a host that was
// updated, `pdmux-agent` can be an older agent that does not know the command it is told
// to run. What tells a session to run a command names it by ownCommand, and `doctor` says
// when the two files are not one.

// ownCommand is how the shell this process was started from runs this agent: the short
// name when that is this very file, else the file's full path, quoted for a POSIX shell.
func ownCommand(deps Deps) string {
	if found := onPath(deps.Env["PATH"]); found != "" && sameFile(found, deps.Executable) {
		return BinaryName
	}
	// A path no line can hold is not one a person could paste either.
	if deps.Executable == "" || strings.ContainsFunc(deps.Executable, func(r rune) bool { return r < ' ' || r == 0x7f }) {
		return BinaryName
	}
	return shellWord(deps.Executable)
}

// onPath is the `pdmux-agent` a shell with this PATH runs, "" for none. An empty entry is
// the folder the shell is in, as it is to the shell.
func onPath(path string) string {
	for _, dir := range filepath.SplitList(path) {
		if found := filepath.Join(dir, BinaryName); isProgram(found) {
			return found
		}
	}
	return ""
}

// sameFile says two paths name one file, through any links.
func sameFile(a, b string) bool {
	one, err := os.Stat(a)
	if err != nil {
		return false
	}
	two, err := os.Stat(b)
	return err == nil && os.SameFile(one, two)
}

var plainWord = regexp.MustCompile(`^[A-Za-z0-9._:/@=-]+$`)

// shellWord is one word of a command a person or a program can paste into a POSIX shell.
func shellWord(word string) string {
	if plainWord.MatchString(word) {
		return word
	}
	return shellQuote(word)
}

// commandVersionWait bounds asking the file on the PATH for its version.
const commandVersionWait = 2 * time.Second

// doctorCommand is doctor's line about the name `pdmux-agent` on this PATH: whether it is
// the agent that serves configPath, and the command that makes it so. It changes nothing.
//
// The agent is the file the service starts, not the one doctor runs as: typed by its short
// name, doctor IS the file on the PATH and would find itself.
func doctorCommand(ctx context.Context, deps Deps, installed []Instance, configPath, wsURL string) Check {
	check := Check{Name: "command", OK: true}
	agent := deps.Executable
	at := slices.IndexFunc(installed, func(row Instance) bool {
		return row.UnitPath != "" && row.ConfigPath != "" && row.ConfigPath == configPath
	})
	if at >= 0 {
		if agent = serviceProgram(installed[at]); agent == "" {
			check.Detail = fmt.Sprintf("the file the service starts is not known: %s could not be read", installed[at].UnitPath)
			return check
		}
	}
	found := onPath(deps.Env["PATH"])
	switch {
	case found == "":
		check.Detail = fmt.Sprintf("%s is not on this PATH; run it as %s", BinaryName, shellWord(agent))
		return check
	case sameFile(found, agent):
		check.Detail = fmt.Sprintf("%s on this PATH is the agent, %s", BinaryName, agent)
		return check
	}
	found, _ = filepath.Abs(found)
	said := func(path string) string {
		if version := programVersion(ctx, deps, path); version != "" {
			return path + " (" + version + ")"
		}
		return path
	}
	check.Detail = fmt.Sprintf("%s on this PATH is %s, another file than the agent, %s; an update replaces only the agent", BinaryName, said(found), said(agent))
	fix := commandFix(found, agent, at >= 0 && installed[at].Name == "" && !installed[at].User, wsURL)
	if fix == "" {
		fix = "Run the agent as " + shellWord(agent)
	} else {
		fix = "To bring it up to date: " + fix
	}
	// A new install is like this until its first update: nothing to do yet, and the command
	// would leave it as it is, so it is said and is no warning.
	if check.Warn = !sameContent(found, agent); !check.Warn {
		check.Detail += ". The two hold the same now; after an update they do not"
	}
	check.Detail += ". " + fix
	return check
}

// doctorFile is doctor's line about a file the service's account cannot replace, so that no update
// can succeed; ok is false when it can, or when there is nothing to judge by. The rule is the
// installer's (placeExec), for a host that was installed before it or changed since.
func doctorFile(goos string, installed []Instance, configPath string, writable, owned func(path, serviceUser string) bool) (check Check, ok bool) {
	at := slices.IndexFunc(installed, func(row Instance) bool {
		return row.UnitPath != "" && row.ConfigPath != "" && row.ConfigPath == configPath
	})
	if at < 0 {
		return Check{}, false
	}
	account := unitAccount(installed[at].UnitPath)
	if account == "" && (!installed[at].User || asRoot()) {
		// Root replaces any file, and whose a per-user service is, root's doctor does not know.
		return Check{}, false
	}
	file := serviceProgram(installed[at])
	if real, err := filepath.EvalSymlinks(file); err == nil {
		file = real
	} else {
		return Check{}, false
	}
	who := account
	if who == "" {
		who = "this user"
	}
	check = Check{Name: "agent file", OK: true, Warn: true}
	switch {
	case !writable(filepath.Dir(file), account):
		check.Detail = fmt.Sprintf("%s cannot be replaced by %s, who may not write in %s, so no update of the agent can succeed. Install the agent again: that puts it where it can be replaced", file, who, filepath.Dir(file))
	case goos == "linux" && !owned(file, account):
		check.Detail = fmt.Sprintf("%s does not belong to %s, so no update of the agent can succeed. Fix it with: %schown %s %s", file, who, pick(asRoot(), "", "sudo "), pick(account == "", "\"$(id -un)\"", shellWord(account)), shellWord(file))
	default:
		return Check{}, false
	}
	return check, true
}

// commandFix is the command that makes the file on the PATH the agent's, "" where none is safe.
//
// ⚠ NEVER A LINK FROM ROOT'S FOLDER TO THE SERVICE'S FILE, NOR A COPY OF IT THERE. The service
// account can replace that file, and root runs what the name on its PATH is (placeExec). Root's
// copy comes from the server through the install script, which checks it. Within one account's
// own folders a link gives nobody anything.
func commandFix(found, agent string, systemService bool, wsURL string) string {
	folder, ok := folderOwner(found)
	if !ok {
		return ""
	}
	if folder == int(systemUID) {
		origin := serverOrigin(wsURL)
		if !systemService || origin == "" {
			return ""
		}
		return "curl -fsSL " + shellWord(origin+"/install.sh") + " | " + pick(asRoot(), "sh", "sudo sh")
	}
	if owner, ok := folderOwner(agent); !ok || owner != folder {
		return ""
	}
	return "ln -sf " + shellWord(agent) + " " + shellWord(found)
}

// serverOrigin is the address the install script is served at, from the agent's endpoint.
func serverOrigin(wsURL string) string {
	base, ok := strings.CutSuffix(wsURL, protocol.AgentWSPath)
	rest, isWS := strings.CutPrefix(base, "ws")
	if !ok || !isWS || strings.Contains(base, "@") {
		return ""
	}
	return "http" + rest
}

// programVersion is what path says its version is, "" when it does not say.
// ⚠ ROOT RUNS NOTHING IT ONLY FOUND: another account may have put the file there.
func programVersion(ctx context.Context, deps Deps, path string) string {
	if sameFile(path, deps.Executable) {
		return AgentVersion
	}
	if asRoot() {
		return ""
	}
	return activity.ParseVersion(sys.Run(ctx, path, []string{"--version"}, sys.Options{
		TimeoutMs: int(commandVersionWait / time.Millisecond), Env: sys.ChildEnv(), MaxOutput: 4096,
	}))
}

// serviceProgram is the file an installed service starts, "" when its file does not say.
func serviceProgram(row Instance) string {
	read := readSettings
	if asRoot() {
		read = func(path string) ([]byte, error) { data, _, err := readNoFollow(path); return data, err }
	}
	data, err := read(row.UnitPath)
	if err != nil {
		return ""
	}
	program := ""
	if row.Platform == PlatformLaunchd {
		_, after, _ := strings.Cut(string(data), "<key>ProgramArguments</key>")
		_, after, _ = strings.Cut(after, "<string>")
		word, _, _ := strings.Cut(after, "</string>")
		program = html.UnescapeString(word)
	} else {
		for line := range strings.Lines(string(data)) {
			if value, ok := strings.CutPrefix(strings.TrimSpace(line), "ExecStart="); ok && value != "" {
				program = firstUnitWord(value)
				break
			}
		}
	}
	if !filepath.IsAbs(program) {
		return ""
	}
	return program
}

var quotedUnitWord = regexp.MustCompile(`^"((?:[^"\\]|\\.)*)"`)

// firstUnitWord is the first word of a unit's command line, as systemdQuote or a bare path writes it.
func firstUnitWord(line string) string {
	quoted := quotedUnitWord.FindStringSubmatch(line)
	if quoted == nil {
		word, _, _ := strings.Cut(line, " ")
		return word
	}
	return strings.NewReplacer(`\\`, `\`, `\"`, `"`, "%%", "%", "$$", "$").Replace(quoted[1])
}

// sameContent says two files hold the same bytes. Neither open waits for a FIFO.
func sameContent(a, b string) bool {
	one, oneSize := fileSum(a, -1)
	two, _ := fileSum(b, oneSize)
	return one != nil && slices.Equal(one, two)
}

// fileSum is a regular file's sum and size; with size >= 0, nil for a file of another size.
func fileSum(path string, size int64) ([]byte, int64) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || size >= 0 && info.Size() != size {
		return nil, 0
	}
	sum := sha256.New()
	if _, err := io.CopyN(sum, file, info.Size()); err != nil {
		return nil, 0
	}
	return sum.Sum(nil), info.Size()
}
