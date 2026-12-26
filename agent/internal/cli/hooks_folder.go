package cli

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// Claude Code reads a plugin from `<its folder>/skills/<name>/` when a session starts,
// without asking and without a line in any settings file. So the hooks the agent adds by
// itself are one folder of its own there, and no file of the person's is opened for writing.
//
// Checked with Claude Code 2.1.157 and 2.1.348 (2026-12-16): 2.1.156 does not read the
// place; 2.1.157 drops every hook of a plugin that names one event it does not know, so
// the events are still chosen by version (installableEvents).
const (
	hookFolderName  = "pdmux-agent"
	hookFolderSince = "2.1.157"
	// hookPluginKey is the folder in Claude's own `enabledPlugins`.
	hookPluginKey = hookFolderName + "@skills-dir"
	// hookContent numbers what the agent writes. A folder with a higher one was written by
	// a newer agent of this account and is not rewritten by this one.
	hookContent = 3
	// hookMaxBinaries bounds how many agent files one hook command tries.
	hookMaxBinaries = 4
)

const (
	folderMarkerName = ".pdmux.json"
	folderPlugin     = ".claude-plugin/plugin.json"
	folderHooks      = "hooks/hooks.json"
	folderIgnore     = ".gitignore"
	folderInlet      = "hooks/inlet.js"
	// folderStaging holds a folder until it is whole. It is in Claude's own folder, for the
	// rename, and outside `skills/`, where Claude would read it half written.
	folderStaging = ".pdmux-agent-hooks.tmp"
)

// folderFileNames are in the order an update writes them: a file before the one that names it.
var folderFileNames = []string{folderPlugin, folderInlet, folderHooks, folderIgnore}

// folderFileSince is the content a file came with; an older folder does not have it.
var folderFileSince = map[string]int{folderInlet: 3}

// folderMarker says the folder is the agent's and what it wrote in it.
type folderMarker struct {
	Content int `json:"content"`
	// Agent is the version that wrote it, for a person reading.
	Agent string `json:"agent"`
	// Writer is which agent of the account wrote it last (its config file): only that one
	// adds events, so that two agents that find different Claude versions settle.
	Writer string `json:"writer"`
	// Files are the sha256 sums a file may have: one, or the old and the new while an
	// update is being written. Anything else was changed by a person.
	Files map[string][]string `json:"files"`
}

// claudeFolder is what is at the folder's path.
type claudeFolder struct {
	// there is whether anything is; ours whether it carries the agent's marker; edited
	// whether something in it is not what the agent wrote.
	there, ours, edited bool
	// unfinished is an update that was cut off.
	unfinished bool
	marker     folderMarker
	events     []string
	binaries   []string
}

// hookGuarded is the command of the folder's hooks: the first of the agent files that is
// here. With none here it does nothing and succeeds, so removing the agent alone leaves no
// error in anybody's session.
func hookGuarded(binaries []string, provider string) string {
	var out strings.Builder
	for i, binary := range binaries {
		word := "if"
		if i > 0 {
			word = "elif"
		}
		quoted := shellQuote(binary)
		fmt.Fprintf(&out, "%s [ -x %s ]; then %s hook %s; ", word, quoted, quoted, provider)
	}
	return out.String() + "fi"
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

// folderFiles is the folder's content. Everything in it comes from this binary: the server
// sends no text, path or command that ends up here.
func folderFiles(events, binaries []string) map[string][]byte {
	hooks := map[string][]hookGroup{}
	for _, event := range events {
		if event != hookWaitEvent && event != hookInletEvent {
			hooks[event] = append(hooks[event], hookGroup{Hooks: []hookEntry{{Type: "command", Command: hookGuarded(binaries, "claude"), Timeout: hookTimeoutSeconds}}})
		}
	}
	if slices.Contains(events, hookWaitEvent) {
		for _, event := range hookWaitEvents {
			if !slices.Contains(events, event) {
				continue
			}
			hooks[event] = append(hooks[event], hookGroup{Hooks: []hookEntry{{Type: "command", Command: hookGuarded(binaries, "claude "+hookWaitWord), Timeout: hookWaitSeconds, Async: true, AsyncRewake: true}}})
		}
	}
	file := map[string]any{"description": "Reports this session's state to the pdmux agent.", "hooks": hooks}
	if slices.Contains(events, hookInletEvent) {
		file["description"] = "Reports this session's state to the pdmux agent, and takes what its person writes in pdmux's chat."
		file["modules"] = []string{"./" + strings.TrimPrefix(folderInlet, "hooks/")}
	}
	plugin := map[string]any{
		"name":        hookFolderName,
		"version":     fmt.Sprintf("1.0.%d", hookContent),
		"description": "Tells the pdmux agent on this host what Claude Code is doing, and gives it what you write in pdmux's chat. Written by pdmux-agent; take it out with: pdmux-agent hooks uninstall",
		"author":      map[string]string{"name": "pdmux"},
	}
	return map[string][]byte{
		folderPlugin: prettyJSON(plugin),
		folderHooks:  prettyJSON(file),
		folderInlet:  []byte(inletMod(binaries)),
		folderIgnore: []byte("*\n"),
	}
}

func prettyJSON(value any) []byte {
	text := jsonText{data: []byte("{}\n")}
	node := text.root()
	text.replace(node, []byte(text.member("", compactJSON(value), false, "", "  ", "\n")))
	return text.data
}

func sumOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// readClaudeFolder says what is at path without following a link.
func readClaudeFolder(path string) (claudeFolder, error) {
	var found claudeFolder
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return found, nil
	}
	if err != nil {
		return found, err
	}
	found.there = true
	if !info.IsDir() {
		return found, nil
	}
	data, err := readPlain(filepath.Join(path, folderMarkerName))
	if err != nil || json.Unmarshal(data, &found.marker) != nil || len(found.marker.Files) == 0 {
		return found, nil
	}
	found.ours = true
	if found.marker.Content > hookContent {
		// A newer agent's: its files are its own business. What it calls is still read.
		found.events, found.binaries = readFolderHooks(path)
		return found, nil
	}
	// The plugin file says its content's number, so every update of the content changes it.
	updating := len(found.marker.Files[folderPlugin]) > 1
	for _, name := range folderFileNames {
		data, err := readPlain(filepath.Join(path, filepath.FromSlash(name)))
		sums := found.marker.Files[name]
		if errors.Is(err, fs.ErrNotExist) && folderFileSince[name] > 0 && (len(sums) == 0 && found.marker.Content < folderFileSince[name] || len(sums) == 1 && updating) {
			// Of a folder from before the file, or cut off before it was written.
			continue
		}
		if err != nil || !slices.Contains(sums, sumOf(data)) {
			found.edited = true
		}
		found.unfinished = found.unfinished || len(sums) > 1
	}
	if !onlyOurFiles(path) {
		found.edited = true
	}
	found.events, found.binaries = readFolderHooks(path)
	return found, nil
}

// onlyOurFiles is whether nothing but the agent's files is in the folder. What macOS's
// Finder leaves in a folder somebody looked at does not count.
func onlyOurFiles(path string) bool {
	known := map[string]bool{".": true, ".claude-plugin": true, "hooks": true, folderMarkerName: true}
	for _, name := range folderFileNames {
		known[name] = true
	}
	err := filepath.WalkDir(path, func(at string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, _ := filepath.Rel(path, at)
		if entry.Name() == ".DS_Store" {
			return nil
		}
		if !known[filepath.ToSlash(name)] || entry.Type()&fs.ModeSymlink != 0 {
			return errors.New("not ours")
		}
		return nil
	})
	return err == nil
}

// readPlain reads a regular file that is not a link.
func readPlain(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errNotRegular
	}
	return readSettings(path)
}

// readFolderHooks is which events the folder's hooks file answers, and the agent files its
// command tries.
func readFolderHooks(path string) (events, binaries []string) {
	data, err := readPlain(filepath.Join(path, filepath.FromSlash(folderHooks)))
	if err != nil {
		return nil, nil
	}
	var file struct {
		Modules []string `json:"modules"`
		Hooks   map[string][]struct {
			Hooks []struct {
				Command string `json:"command"`
			} `json:"hooks"`
		} `json:"hooks"`
	}
	if json.Unmarshal(data, &file) != nil {
		return nil, nil
	}
	for event, groups := range file.Hooks {
		for _, group := range groups {
			for _, hook := range group.Hooks {
				if found := quotedPaths(hook.Command); len(found) > 0 && strings.Contains(hook.Command, " hook claude") {
					binaries = found
					if strings.Contains(hook.Command, " hook claude "+hookWaitWord) {
						events = append(events, hookWaitEvent)
						continue
					}
					events = append(events, event)
				}
			}
		}
	}
	if len(file.Modules) > 0 {
		events = append(events, hookInletEvent)
	}
	slices.Sort(events)
	return slices.Compact(events), binaries
}

// quotedPaths are the single-quoted words of a command this package wrote, each once.
func quotedPaths(command string) []string {
	var out []string
	for at := 0; at < len(command); at++ {
		if command[at] != '\'' {
			continue
		}
		var word strings.Builder
		for at++; at < len(command); at++ {
			if command[at] != '\'' {
				word.WriteByte(command[at])
			} else if strings.HasPrefix(command[at:], `'\''`) {
				word.WriteByte('\'')
				at += 3
			} else {
				break
			}
		}
		if path := word.String(); filepath.IsAbs(path) && !slices.Contains(out, path) {
			out = append(out, path)
		}
	}
	return out
}

// writeClaudeFolder puts the folder in place whole, or brings one of the agent's own to
// events and binaries. stage is where it is put together (folderStaging in the CLI's
// folder); beforeSwap is a test's, run before each step another process could see.
//
// ⚠ A NEW FOLDER APPEARS IN ONE RENAME. AN EXISTING ONE IS CHANGED FILE BY FILE, because
// taking it away for a moment stops the hooks of every open session. The marker first
// allows the old and the new sum of each file, then each file is renamed into place, then
// the marker says the new ones: whatever the moment of a kill, what is there is the
// agent's own, and the next start finishes it.
func writeClaudeFolder(path, stage string, was claudeFolder, events, binaries []string, writer, version string, beforeSwap func(string)) error {
	if err := clearStaging(stage); err != nil {
		return err
	}
	files := folderFiles(events, binaries)
	marker := folderMarker{Content: hookContent, Agent: version, Writer: writer, Files: map[string][]string{}}
	for name, data := range files {
		marker.Files[name] = []string{sumOf(data)}
	}
	step := func(at string) {
		if beforeSwap != nil {
			beforeSwap(at)
		}
	}
	defer func() { _ = clearStaging(stage) }()
	put := func(name string, data []byte) error {
		at := filepath.Join(stage, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(at), 0o700); err != nil {
			return err
		}
		return writeNew(at, data)
	}
	if !was.there {
		for name, data := range files {
			if err := put(name, data); err != nil {
				return err
			}
		}
		if err := put(folderMarkerName, prettyJSON(marker)); err != nil {
			return err
		}
		step(path)
		return os.Rename(stage, path)
	}
	between := marker
	between.Files = map[string][]string{}
	for name, sums := range marker.Files {
		all := append(append([]string(nil), was.marker.Files[name]...), sums...)
		slices.Sort(all)
		between.Files[name] = slices.Compact(all)
	}
	replace := func(name string, data []byte) error {
		if err := put(name, data); err != nil {
			return err
		}
		step(filepath.Join(path, filepath.FromSlash(name)))
		return os.Rename(filepath.Join(stage, filepath.FromSlash(name)), filepath.Join(path, filepath.FromSlash(name)))
	}
	if err := replace(folderMarkerName, prettyJSON(between)); err != nil {
		return err
	}
	for _, name := range folderFileNames {
		if err := replace(name, files[name]); err != nil {
			return err
		}
	}
	return replace(folderMarkerName, prettyJSON(marker))
}

// writeNew writes a file that must not be there yet, for its owner alone, and its bytes
// to the disk.
func writeNew(path string, data []byte) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	return err
}

// removeClaudeFolder takes the agent's own folder out: moved out of `skills/` in one step
// first, so that Claude never reads a part of it.
func removeClaudeFolder(path, stage string) error {
	if err := clearStaging(stage); err != nil {
		return err
	}
	if err := os.Rename(path, stage); err != nil {
		return err
	}
	return clearStaging(stage)
}

// clearStaging takes away what an earlier run left half done. Only names the agent writes
// are deleted: a folder of that name holding anything else is somebody's, and stays.
func clearStaging(stage string) error {
	info, err := os.Lstat(stage)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || !onlyOurFiles(stage) {
		return fmt.Errorf("%s is there and is not the agent's", stage)
	}
	return os.RemoveAll(stage)
}
