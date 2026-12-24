package sys

// Finding a binary a service manager's PATH cannot see.
//
// THE PROBLEM, MEASURED TWICE: the agent runs under `systemd --user` or launchd,
// whose PATH is a handful of system directories and nothing else. Anything a
// person installed for themselves — a version manager, a package manager's
// prefix — is invisible to it, and the failure is always the same shape:
// `exec: "<tool>": executable file not found in $PATH`.
//
//	coding CLIs   `codex` sat in `~/.nvm/versions/node/<v>/bin`, so usage came
//	              back empty and read as "not installed".
//	tmux          installed via a package manager into `/opt/homebrew/bin`, so
//	              every `session` terminal was refused while `shell` ones worked.
//
// So this is not a usage-collection concern; it is what "run a tool on this host"
// means here, which is why it lives beside Run.

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

// extraBinDirs are the per-user install locations a login shell would have on
// PATH and a service manager does not. Ordered: explicit user bin first, then
// version managers, then system-wide package managers.
func extraBinDirs(home string) []string {
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if home == "" {
		return nil
	}
	dirs := []string{
		filepath.Join(home, ".local", "bin"),
		filepath.Join(home, "bin"),
		filepath.Join(home, ".volta", "bin"),
		filepath.Join(home, ".bun", "bin"),
		filepath.Join(home, ".asdf", "shims"),
		filepath.Join(home, ".cargo", "bin"),
		filepath.Join(home, "go", "bin"),
		// Both package-manager prefixes: the first is the Apple-silicon default,
		// the second is the Intel one — and neither is on a launchd PATH.
		"/opt/homebrew/bin",
		"/usr/local/bin",
	}
	// nvm keeps one directory per installed runtime and no stable "current"
	// symlink, so the versions are globbed and searched newest-name-last — a host
	// with several node versions should get the one it most likely uses, not the
	// first one alphabetically.
	if matches, err := filepath.Glob(filepath.Join(home, ".nvm", "versions", "node", "*", "bin")); err == nil {
		sort.Sort(sort.Reverse(sort.StringSlice(matches)))
		dirs = append(dirs, matches...)
	}
	return dirs
}

// PersonalBinDirs are those locations, for whoever has to know whether a person has a program
// of a name already.
func PersonalBinDirs(home string) []string { return extraBinDirs(home) }

// IsProgram reports whether path is a file this host can start.
func IsProgram(path string) bool { return isProgramOn(runtime.GOOS, os.Getenv("PATHEXT"), path) }

// isProgramOn is IsProgram for a named platform.
//
// ⚠ WINDOWS HAS NO EXECUTE BIT. Go reports 0666 for every ordinary file there, so asking
// for the bit rejects each program that is installed. The extension is what decides.
func isProgramOn(goos, pathExt, path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if goos != "windows" {
		return info.Mode().Perm()&0o111 != 0
	}
	own := filepath.Ext(path)
	for _, ext := range programExtensions(pathExt) {
		if strings.EqualFold(own, ext) {
			return true
		}
	}
	return false
}

// programExtensions is PATHEXT without what CreateProcess cannot start: a .js or .py on
// that list needs the shell's file association, which nothing here goes through.
func programExtensions(pathExt string) []string {
	var out []string
	for _, ext := range strings.Split(pathExt, ";") {
		switch ext = strings.ToLower(strings.TrimSpace(ext)); ext {
		case ".com", ".exe", ".bat", ".cmd":
			out = append(out, ext)
		}
	}
	if len(out) == 0 {
		return []string{".com", ".exe", ".bat", ".cmd"}
	}
	return out
}

// ProgramIn is the program called name in dir, or "". On Windows a bare name is tried
// with each extension of PATHEXT, in its order, as a shell there does.
func ProgramIn(dir, name string) string {
	return programIn(runtime.GOOS, os.Getenv("PATHEXT"), dir, name)
}

func programIn(goos, pathExt, dir, name string) string {
	candidate := filepath.Join(dir, name)
	if isProgramOn(goos, pathExt, candidate) {
		return candidate
	}
	if goos == "windows" {
		for _, ext := range programExtensions(pathExt) {
			if isProgramOn(goos, pathExt, candidate+ext) {
				return candidate + ext
			}
		}
	}
	return ""
}

// ProgramOnPath is the first program called name in the directories of path, or "".
// Relative and empty entries are skipped: they would mean this service's working
// directory, which is not a person's.
func ProgramOnPath(name, path string) string {
	for _, dir := range filepath.SplitList(path) {
		if dir == "" || !filepath.IsAbs(dir) {
			continue
		}
		if found := ProgramIn(dir, name); found != "" {
			return found
		}
	}
	return ""
}

// ResolveBinary returns the path to run for bin.
//
// PATH first, so an operator who put something on it wins. Then the per-user
// locations above. A name that resolves nowhere is returned unchanged, so the
// caller's error stays the ordinary "not installed" it has always been rather
// than becoming a path that was never on this host.
//
// `home` may be empty, in which case the current user's is used.
func ResolveBinary(bin string, home string) string {
	if bin == "" {
		return bin
	}
	// An explicit path is the operator's decision; never second-guess it.
	if filepath.IsAbs(bin) || filepath.Dir(bin) != "." {
		return bin
	}
	if found, err := exec.LookPath(bin); err == nil {
		return found
	}
	for _, dir := range extraBinDirs(home) {
		if found := ProgramIn(dir, bin); found != "" {
			return found
		}
	}
	return bin
}

// ResolveBinaryIn is ResolveBinary against a given PATH first: the first executable
// of that name in an absolute directory of `path`, then exactly what ResolveBinary
// does. An empty `path` is ResolveBinary. Relative and empty entries are skipped,
// since they would mean this service's working directory.
func ResolveBinaryIn(bin string, path string, home string) string {
	if bin == "" || path == "" || filepath.IsAbs(bin) || filepath.Dir(bin) != "." {
		return ResolveBinary(bin, home)
	}
	if found := ProgramOnPath(bin, path); found != "" {
		return found
	}
	return ResolveBinary(bin, home)
}

// EnvWithPath is env with PATH set to path, the other entries kept in order.
func EnvWithPath(env []string, path string) []string { return EnvWith(env, "PATH", path) }
