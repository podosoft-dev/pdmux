package activity

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/sys"
)

// `opencode models` writes in the folders it reads its settings from: a "$schema" line into a
// settings file that has none, a settings file where there is none, a .gitignore, and a package
// it has npm fetch. Even `opencode --version` makes the main folder (read in the program of
// 1.19.6 and measured with it, 2026-12-16). A person asked for none of that when the agent
// looked at what is installed.
//
// So it is asked with folders of its own: the settings files are copies, the rest is links to
// the person's, and what it would have npm fetch is said to be there. Its other folders, with
// the sign-ins and the model catalogue, stay the person's, as whenever it runs.

// openCodeSettings are the files it may write to; what npm would write is left out.
var (
	openCodeSettings = []string{"opencode.json", "opencode.jsonc", "config.json", "config"}
	openCodeFetched  = []string{"node_modules", "package.json", "package-lock.json", "bun.lock", "bun.lockb", ".gitignore"}
)

// openCodeLock says that the one package it looks for is there, in npm's own form.
const openCodeLock = `{"lockfileVersion":3,"packages":{"":{"dependencies":{"@opencode-ai/plugin":"*"}}}}`

// openCodeFolder is how a copy's folder is called in the state directory. An agent that is
// ended during a look leaves it behind, and a later look removes it (sweepOpenCodeLooks).
const openCodeFolder = "opencode-look-"

// openCodeLockName is the file in a copy's folder whose lock says that it is in use.
const openCodeLockName = "lock"

// openCodeLookName is a name that os.MkdirTemp makes from openCodeFolder.
var openCodeLookName = regexp.MustCompile(`^` + openCodeFolder + `[0-9]+$`)

// sweepOpenCodeLooks removes the folders in stateDir that looks of ended agents left. Only a
// folder with a name of ours: not a link, not a file. One whose lock is held stays. One that
// says nothing of who uses it, as an older agent made them, stays for an hour.
func sweepOpenCodeLooks(stateDir string, now time.Time) {
	// A folder that cannot be read has nothing to remove.
	entries, _ := os.ReadDir(stateDir)
	for _, entry := range entries {
		// An entry is what is there itself: a link to a folder is not a folder.
		if !entry.IsDir() || !openCodeLookName.MatchString(entry.Name()) {
			continue
		}
		folder := filepath.Join(stateDir, entry.Name())
		held, marked := openCodeLockOf(folder)
		if held {
			continue
		}
		if !marked {
			info, err := entry.Info()
			if err != nil || now.Sub(info.ModTime()) <= time.Hour {
				continue
			}
		}
		_ = os.RemoveAll(folder)
	}
}

// openCodeLockOf says whether somebody holds folder's lock, and, when nobody does, whether
// the one who made it had taken it.
func openCodeLockOf(folder string) (held, marked bool) {
	file, err := os.OpenFile(filepath.Join(folder, openCodeLockName), os.O_RDWR, 0)
	if err != nil {
		return false, false
	}
	defer file.Close()
	locked, err := tryLockFile(file)
	if err != nil {
		return false, false
	}
	if !locked {
		return true, false
	}
	info, err := file.Stat()
	return false, err == nil && info.Size() > 0
}

// openCodeHold marks look as in use for as long as the file it gives is open. nil when the
// system does not lock it: the folder then goes by its age.
func openCodeHold(look string) *os.File {
	file, err := os.OpenFile(filepath.Join(look, openCodeLockName), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil
	}
	// The byte is written only under the lock: an empty file says nothing yet.
	if locked, _ := tryLockFile(file); locked {
		if _, err := file.Write([]byte{'1'}); err == nil {
			return file
		}
	}
	_ = file.Close()
	return nil
}

// openCodeEnv is env for asking opencode something, and done removes its folders. held is the
// file whose lock keeps them, for what is run with env to inherit. settings is false when what
// the person set is not in them, so that the models are not known. lookEnv is nil when there are
// no folders at all: then nothing is run.
func openCodeEnv(env []string, stateDir string) (lookEnv []string, held *os.File, done func(), settings bool) {
	home := sys.EnvValue(env, "HOME")
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if home == "" || os.MkdirAll(stateDir, 0o700) != nil {
		return nil, nil, nil, false
	}
	look, err := os.MkdirTemp(stateDir, openCodeFolder)
	if err != nil {
		return nil, nil, nil, false
	}
	held = openCodeHold(look)
	from := sys.EnvValue(env, "XDG_CONFIG_HOME")
	if from == "" {
		from = filepath.Join(home, ".config")
	}
	managed := sys.EnvValue(env, "OPENCODE_TEST_MANAGED_CONFIG_DIR")
	if managed == "" {
		managed = openCodeManaged()
	}
	// What is beside its folder is linked too: a setting may say `{file:../key}`.
	err = errors.Join(
		linkAll(from, filepath.Join(look, "config"), "opencode"),
		openCodeSettingsIn(filepath.Join(from, "opencode"), filepath.Join(look, "config", "opencode")),
		openCodeSettingsIn(filepath.Join(home, ".opencode"), filepath.Join(look, "home", ".opencode")),
		openCodeSettingsIn(managed, filepath.Join(look, "managed")),
	)
	// Files named in the environment may be anywhere and name others beside them.
	settings = err == nil && sys.EnvValue(env, "OPENCODE_CONFIG") == "" && sys.EnvValue(env, "OPENCODE_CONFIG_DIR") == ""
	// HOME stays: a setting may name a file in it. The program has a name of its own for the
	// folder it looks for .opencode in, and one for what an administrator manages.
	for name, value := range map[string]string{
		"XDG_CONFIG_HOME": filepath.Join(look, "config"), "OPENCODE_TEST_HOME": filepath.Join(look, "home"),
		"OPENCODE_TEST_MANAGED_CONFIG_DIR": filepath.Join(look, "managed"), "OPENCODE_DISABLE_PROJECT_CONFIG": "1",
	} {
		env = sys.EnvWith(env, name, value)
	}
	// The lock's file is closed first: Windows does not remove an open one.
	done = func() {
		if held != nil {
			_ = held.Close()
		}
		_ = os.RemoveAll(look)
	}
	return env, held, done, settings
}

// openCodeManaged is where an administrator puts settings for every account.
func openCodeManaged() string {
	switch runtime.GOOS {
	case "darwin":
		return "/Library/Application Support/opencode"
	case "windows":
		return filepath.Join(os.Getenv("ProgramData"), "opencode")
	}
	return "/etc/opencode"
}

// openCodeSettingsIn makes to what the settings folder from is, for reading. A from that is not
// there makes none: the program leaves a missing one out.
func openCodeSettingsIn(from, to string) error {
	if _, err := os.Stat(from); errors.Is(err, fs.ErrNotExist) {
		if filepath.Base(to) != "opencode" {
			return nil
		}
		// Its main folder it would make itself, with a file and npm's package.
		if err := os.MkdirAll(to, 0o700); err != nil {
			return err
		}
	} else if err := linkAll(from, to, slices.Concat(openCodeSettings, openCodeFetched)...); err != nil {
		return err
	}
	for _, name := range openCodeSettings {
		// Through a link too, as dotfiles are kept: the copy is of what it points to.
		text, err := os.ReadFile(filepath.Join(from, name))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err := errors.Join(err, os.WriteFile(filepath.Join(to, name), text, 0o600)); err != nil {
			return err
		}
	}
	return errors.Join(
		os.Mkdir(filepath.Join(to, "node_modules"), 0o700),
		os.WriteFile(filepath.Join(to, "package-lock.json"), []byte(openCodeLock), 0o600),
	)
}

// linkAll makes the folder to with a link to everything in from but the names of without. Where
// an account may not make links (Windows), a copy does.
func linkAll(from, to string, without ...string) error {
	if err := os.MkdirAll(to, 0o700); err != nil {
		return err
	}
	from, err := filepath.Abs(from)
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(from)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	for _, entry := range entries {
		if slices.Contains(without, entry.Name()) {
			continue
		}
		source, target := filepath.Join(from, entry.Name()), filepath.Join(to, entry.Name())
		if os.Symlink(source, target) == nil {
			continue
		}
		if entry.IsDir() {
			err = os.CopyFS(target, os.DirFS(source))
		} else if text, readErr := os.ReadFile(source); readErr != nil {
			err = readErr
		} else {
			err = os.WriteFile(target, text, 0o600)
		}
		if err != nil {
			return err
		}
	}
	return nil
}
