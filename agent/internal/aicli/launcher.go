package aicli

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// launcherText is the short program that starts a CLI as it was installed. It ends by becoming
// the CLI, so the process has the CLI's name and no shell stands between it and the terminal.
//
// Only what it is told is in it, quoted: nothing of a list is read by the shell as code.
func (k *Keeper) launcherText(programID string, one *version) string {
	var text strings.Builder
	text.WriteString("#!/bin/sh\n# Written by the pdmux agent, which replaces it. Starts the version that was set in pdmux.\n")
	for _, variable := range one.Launcher.Env {
		fmt.Fprintf(&text, "export %s=%s\n", variable.Name, quoted(*variable.Value))
	}
	words := []string{quoted(filepath.Join(k.folder(programID, one.Folder), filepath.FromSlash(one.Entry)))}
	for _, arg := range one.Launcher.Args {
		words = append(words, quoted(arg))
	}
	text.WriteString("exec " + strings.Join(words, " ") + " \"$@\"\n")
	return text.String()
}

func quoted(word string) string { return "'" + strings.ReplaceAll(word, "'", `'\''`) + "'" }

func (k *Keeper) launcherPath(command string) string {
	return filepath.Join(k.options.Dir, binDir, command)
}

// writeLauncher has the launcher start one, by a rename: whoever starts it meanwhile gets the
// whole of the earlier or of the later.
func (k *Keeper) writeLauncher(programID string, one *version) error {
	if err := k.makeFolder(binDir); err != nil {
		return err
	}
	return replaceFile(k.launcherPath(table[programID].command), k.launcherText(programID, one), 0o755)
}

// removeLauncher takes away the launcher, and what a killed agent left of its next text.
func (k *Keeper) removeLauncher(command string) {
	if k.holds(binDir) {
		_ = os.Remove(k.launcherPath(command))
		_ = os.Remove(nextPath(k.launcherPath(command)))
	}
}

// nextPath is one name, so that an agent that is killed there leaves no more than one.
func nextPath(path string) string {
	return filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".next")
}

// replaceFile writes a file unless it is that already. Its folder is there.
func replaceFile(path, text string, mode os.FileMode) error {
	if had, err := os.ReadFile(path); err == nil && string(had) == text {
		if info, err := os.Stat(path); err == nil && info.Mode().Perm() == mode {
			return nil
		}
	}
	next := nextPath(path)
	_ = os.Remove(next)
	out, err := os.OpenFile(next, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer os.Remove(next)
	defer out.Close()
	if _, err := out.WriteString(text); err != nil {
		return err
	}
	if err := settleFile(out, mode); err != nil {
		return err
	}
	return os.Rename(next, path)
}

// link gives a person's shell the CLI by its name, in ~/.local/bin, and only where the name
// means nothing yet: a CLI that a person installed is the one a person starts. True when
// it made or took away a link.
func (k *Keeper) link(command string, search []string) bool {
	at := filepath.Join(k.options.Home, ".local", "bin", command)
	target := k.launcherPath(command)
	for _, dir := range search {
		path := filepath.Join(dir, command)
		if info, err := os.Stat(path); err != nil || info.IsDir() || path == target || k.isOurs(at, target) && sameEntry(path, at) {
			continue
		}
		return k.unlink(command)
	}
	if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
		return false
	}
	// ⚠ This never replaces anything: ours already, or something of a person's that leads nowhere, stays.
	return os.Symlink(target, at) == nil
}

// unlink takes the link away if it is still the one that was put there.
func (k *Keeper) unlink(command string) bool {
	at := filepath.Join(k.options.Home, ".local", "bin", command)
	return k.isOurs(at, k.launcherPath(command)) && os.Remove(at) == nil
}

// sameEntry is whether two paths lead to one entry of one folder. PATH may spell the home folder
// another way, through a link to it. A link at the paths themselves is not followed.
func sameEntry(a, b string) bool {
	first, err := os.Lstat(a)
	if err != nil {
		return false
	}
	second, err := os.Lstat(b)
	return err == nil && os.SameFile(first, second)
}

func (k *Keeper) isOurs(at, target string) bool {
	to, err := os.Readlink(at)
	return err == nil && to == target
}
