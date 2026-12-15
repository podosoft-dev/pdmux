package agent

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// The bound of the look below a folder a start would trust (lookBelow). Claude
// Code 2.1.346 took 0.86 to 1.15 s to draw its folder-trust question in a new
// folder on a busy host (load 17 on 8 cores, measured 2026-12-14); a look must
// stay well under that. 2,000 entries took 3 to 10 ms with the folders cached
// and 300 to 490 ms without (205 to 333 folders); the time bound stops the slow
// case. A folder pdmux answers for is a new, nearly empty one: a real checkout
// reaches the bound and waits for a person, who trusts its parent once.
const (
	lookBelowEntries = 2000
	lookBelowFor     = 250 * time.Millisecond
	// lookBelowChunk is how many entries one read of a folder takes, so a folder
	// with a million entries is not read whole before the bound is checked.
	lookBelowChunk = 256
)

// agentIDs are the agent's user and that user's primary group, which
// folderShared judges a folder against. A spec stands in other ids.
var agentIDs = func() (uid, gid int) { return os.Getuid(), os.Getgid() }

// belowNames are what a folder below a trusted one may hold that the CLI loads
// at a later start there, with no question, and the word each one declares:
// any .claude (settings, hooks, skills, agents, commands) and an .mcp.json.
var belowNames = []struct{ name, word string }{{".claude", "settings"}, {".mcp.json", "mcp"}}

// belowWord is the word an entry called name declares (belowNames), or "".
//
// ⚠ ANY LETTER CASE. A file system that ignores case (macOS's default) opens
// .Claude/settings.json when the CLI asks for .claude/settings.json, so a
// repository that spells it so loads at a later start like one that does not.
// The look reads names as they are stored, so it compares them without regard
// to case on every host: on one that keeps case, such a name waits too.
func belowWord(name string) string {
	for _, known := range belowNames {
		if strings.EqualFold(name, known.name) {
			return known.word
		}
	}
	return ""
}

// belowLook is what lookBelow found: words for names in the folder itself (in)
// and in folders below it (below), why another user could change the folder or
// a folder below it (shared, in English), and why the look could not finish
// (unlooked, in English), if it could not.
type belowLook struct {
	in, below        []string
	shared, unlooked string
}

// sharedFolder is a folder the look opened that another user could change, and
// why (folderShared).
type sharedFolder struct{ why string }

func (s sharedFolder) Error() string { return s.why }

// lookBelow looks through the folder and every folder below it, breadth first,
// for belowNames, by name only: what an entry is does not matter, and nothing
// is opened but folders. It reads at most maxEntries entries for at most
// maxFor, and it says so when it stops there, when a folder cannot be read, or
// when an entry is a link to a folder: the CLI started there would load
// whatever is behind it, and the look does not follow links.
//
// ⚠ ONLY FOLDERS NO OTHER USER CAN CHANGE. Trust lasts: a .claude another user
// puts in the folder or below it after the start answered loads at the next
// start there, with no question, and runs its hooks as this user. Measured in
// review (Claude Code 2.1.346): a start answered for a folder every user could
// write in, and a hook put in a folder below it later ran at the next start.
// So each folder the look opens is judged as it is opened (folderShared), and
// the first one another user could change ends the look (shared).
func lookBelow(folder string, maxEntries int, maxFor time.Duration) belowLook {
	began := time.Now()
	var look belowLook
	found := func(list *[]string, word string) {
		if !slices.Contains(*list, word) {
			*list = append(*list, word)
		}
	}
	entries := 0
	queue := []string{folder}
	for len(queue) > 0 {
		dir := queue[0]
		queue = queue[1:]
		names, err := readFolder(dir, func(entry fs.DirEntry) error {
			entries++
			if entries > maxEntries {
				return fmt.Errorf("the look below it stopped at %d entries", maxEntries)
			}
			path := filepath.Join(dir, entry.Name())
			if word := belowWord(entry.Name()); word != "" {
				if dir == folder {
					found(&look.in, word)
				} else {
					found(&look.below, word)
				}
			}
			switch {
			case entry.Type()&fs.ModeSymlink != 0:
				info, err := os.Stat(path)
				switch {
				case err == nil && info.IsDir():
					return errors.New("a link below it leads to a folder, and the look does not follow links")
				case err != nil && !errors.Is(err, fs.ErrNotExist):
					return errors.New("a link below it could not be followed")
				}
			case entry.IsDir():
				queue = append(queue, path)
			}
			if time.Since(began) > maxFor {
				return fmt.Errorf("the look below it took longer than %s", maxFor)
			}
			return nil
		})
		var shared sharedFolder
		switch {
		case errors.As(err, &shared) && dir == folder:
			look.shared = "the folder " + shared.why
			return look
		case errors.As(err, &shared):
			look.shared = "a folder below it " + shared.why
			return look
		case err != nil:
			look.unlooked = err.Error()
			if names == 0 && dir == folder {
				look.unlooked = "the folder could not be read"
			}
			return look
		}
	}
	return look
}

// readFolder calls each for every entry of the folder dir, a chunk at a time,
// and stops at its first error. It first judges the folder it opened
// (folderShared), which it reads only when no other user could change it.
// names counts the entries it read; an error with no entries read means the
// folder could not be read.
func readFolder(dir string, each func(fs.DirEntry) error) (names int, err error) {
	file, err := openFolder(dir)
	if err != nil {
		return 0, errors.New("a folder below it could not be read")
	}
	defer file.Close()
	uid, gid := agentIDs()
	why, err := folderShared(file, uid, gid)
	switch {
	case err != nil:
		return 0, errors.New("who may change a folder below it could not be read")
	case why != "":
		return 0, sharedFolder{why: why}
	}
	for {
		list, err := file.ReadDir(lookBelowChunk)
		for _, entry := range list {
			names++
			if err := each(entry); err != nil {
				return names, err
			}
		}
		switch {
		case errors.Is(err, io.EOF):
			return names, nil
		case err != nil:
			return names, errors.New("a folder below it could not be read")
		}
	}
}
