package fs

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// Opener is the part of an `os.Root` that Resolve uses. It is an interface so a
// test can count what reaches the disk; production passes the root itself.
type Opener interface {
	Stat(name string) (os.FileInfo, error)
	Open(name string) (*os.File, error)
}

// Resolve answers "is this printed path a file the files view can open?" and,
// when it is, returns the home-relative path `fsRead` accepts.
//
// homes are the spellings of the home directory a path may arrive in: the one
// the root was opened at, and the same place with its symlinks resolved, because
// a working directory read from the kernel is always the resolved one. base is
// the absolute directory a relative candidate is read against; empty means a
// relative candidate cannot be placed and is refused.
//
// ⚠ OUTSIDE THE HOME IS DECIDED ON THE STRING, BEFORE ANYTHING TOUCHES THE DISK.
// The candidate is cleaned first (so `a/../../etc` is `/etc`, not a walk out and
// back in) and compared with the home lexically; only a path already inside it
// reaches the root. That keeps this from being an existence oracle for the rest
// of the disk, and from waking an automounter on a path somebody printed.
//
// ⚠ AND THE LEXICAL CHECK IS NOT THE FENCE. What is inside by name still goes
// through the `os.Root` handle, which refuses a symlink that leaves the home
// (and, as the package header records, an absolute symlink at all).
func Resolve(root Opener, homes []string, base, candidate string) (string, bool) {
	if candidate == "" || len(candidate) > defaultMaxPathLen || strings.ContainsRune(candidate, 0) {
		return "", false
	}
	var target string
	switch {
	case candidate == "~":
		return "", false // the home is a directory
	case strings.HasPrefix(candidate, "~/") || (runtime.GOOS == "windows" && strings.HasPrefix(candidate, `~\`)):
		if len(homes) == 0 {
			return "", false
		}
		target = filepath.Join(homes[0], candidate[2:])
	case strings.HasPrefix(candidate, "~"):
		return "", false // `~user` is somebody else's home
	case filepath.IsAbs(candidate):
		target = filepath.Clean(candidate)
	default:
		if base == "" || !filepath.IsAbs(base) {
			return "", false
		}
		target = filepath.Join(base, candidate)
	}
	rel, ok := insideHome(homes, target)
	if !ok {
		return "", false
	}
	name := filepath.ToSlash(rel)
	// The answer has to be what `fsRead` accepts, byte for byte. A name it would
	// rewrite (a leading `~`, surrounding spaces) is refused rather than answered
	// with an address that opens something else.
	if clean, err := cleanName(name); err != nil || clean != name {
		return "", false
	}
	info, err := root.Stat(rel)
	if err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	// Opened only once it is known to be a regular file, so a FIFO is never
	// opened (that would block) and "unreadable" is the kernel's answer.
	file, err := root.Open(rel)
	if err != nil {
		return "", false
	}
	refused := Refused(file)
	_ = file.Close()
	if refused {
		return "", false
	}
	return name, true
}

// InHome reports whether an absolute candidate is inside the home by name. It is
// how a caller knows a path belongs to the home's rules (which then decide alone)
// before it looks at any other root: the home keeps precedence.
func InHome(homes []string, candidate string) bool {
	if !filepath.IsAbs(candidate) {
		return false
	}
	_, ok := insideHome(homes, filepath.Clean(candidate))
	return ok
}

// insideHome is target relative to the first home that contains it, by name only.
func insideHome(homes []string, target string) (string, bool) {
	for _, home := range homes {
		if home == "" {
			continue
		}
		rel, err := filepath.Rel(home, target)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			continue
		}
		return rel, true
	}
	return "", false
}

// HomeSpellings returns home and, when it differs, home with its symlinks
// resolved. Both name the same directory; a working directory read from the
// kernel arrives in the second spelling.
func HomeSpellings(home string) []string {
	if home == "" {
		return nil
	}
	homes := []string{filepath.Clean(home)}
	if real, err := filepath.EvalSymlinks(home); err == nil && real != homes[0] {
		homes = append(homes, real)
	}
	return homes
}
