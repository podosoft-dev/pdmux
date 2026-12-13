package cli

import (
	"bufio"
	"os"
	"os/exec"
	"os/user"
	"runtime"
	"sort"
	"strings"
)

// LinkServiceEnv is what the link's service definition carries from the
// environment `link install` runs in: the variables a service manager does not
// supply the way a signed-in session does.
//
// ⚠ ALLOWLIST, NEVER THE WHOLE ENVIRONMENT. The installer is the desktop app (or
// a person's terminal); its environment holds credentials and the state of
// whatever launched it. Only PATH, the login shell and the locale are taken, and
// the rest of a session's shell environment is decided by term.SessionEnv
// wherever the engine starts. The desktop gives its embedded agent the same
// values (apps/desktop/src/local-agent.ts), so an engine started by either agent
// opens the same shell.
//
// Windows takes nothing: a per-user start at logon runs with the user's logon
// environment, which is what the desktop app itself was started with.
func LinkServiceEnv(environment map[string]string, goos string) [][2]string {
	if goos == "windows" {
		return nil
	}
	var out [][2]string
	for name, value := range environment {
		if value == "" || strings.ContainsAny(value, "\n\r\x00") {
			continue
		}
		if name == "PATH" || name == "SHELL" || name == "LANG" || name == "LANGUAGE" || strings.HasPrefix(name, "LC_") {
			out = append(out, [2]string{name, value})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i][0] < out[j][0] })
	return out
}

// loginShell is the account's login shell from the user database, for an engine
// started without SHELL. Empty when it cannot be read; term then falls back.
func loginShell() string {
	account, err := user.Current()
	if err != nil {
		return ""
	}
	switch runtime.GOOS {
	case "darwin":
		output, err := exec.Command("/usr/bin/dscl", ".", "-read", "/Users/"+account.Username, "UserShell").Output()
		if err != nil {
			return ""
		}
		_, shell, _ := strings.Cut(strings.TrimSpace(string(output)), "UserShell:")
		return strings.TrimSpace(shell)
	case "windows":
		return ""
	default:
		file, err := os.Open("/etc/passwd")
		if err != nil {
			return ""
		}
		defer file.Close()
		return passwdShell(bufio.NewScanner(file), account.Uid)
	}
}

// passwdShell reads the shell field of uid's line in a passwd file.
func passwdShell(scanner *bufio.Scanner, uid string) string {
	for scanner.Scan() {
		fields := strings.Split(scanner.Text(), ":")
		if len(fields) >= 7 && fields[2] == uid {
			return fields[6]
		}
	}
	return ""
}
