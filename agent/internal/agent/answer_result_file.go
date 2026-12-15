package agent

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"unicode"
)

// ownResultFile allows the one write pdmux itself asked the CLI for: the
// task's result file (resultFile, `~/<path>`, sent with the answer), which the
// CLI often writes with its Write tool. It lies under the home folder in a
// folder whose name begins with a dot, so writableForAI refuses it; the server
// asks no judge for it and the agent decides alone.
//
// ⚠ EXACTLY THAT FILE, AND NOTHING THAT LEADS ELSEWHERE. The path must be the
// file itself, written from the home folder as it is or with its links
// resolved: no `..`, no other step's file, no file of the same name in another
// folder. No part below the home folder may be a link (a link made earlier
// would carry the write anywhere), and a file already there must have one
// hard link (its other name may be anywhere). The parts that do not exist yet
// are made by the CLI.
func ownResultFile(resultFile, path string) error {
	no := func(what string) error {
		return refuse("ANSWER_PATH", "The AI may allow a write outside the session's working folder only to the result file pdmux named for this step, and not %s; a person answers", what)
	}
	rel, found := strings.CutPrefix(resultFile, "~/")
	if !found || !filepath.IsLocal(rel) || strings.IndexFunc(rel, unicode.IsControl) >= 0 {
		return no("when pdmux named no file inside the home folder")
	}
	rel = filepath.Clean(rel)
	home, err := homeFolder()
	if err != nil || home == "" {
		return no("where the agent cannot tell the home folder")
	}
	real, err := filepath.EvalSymlinks(home)
	if err != nil {
		return no("where the agent cannot read the home folder")
	}
	if path != filepath.Join(home, rel) && path != filepath.Join(real, rel) {
		return no("to another file")
	}
	at := real
	parts := strings.Split(rel, string(filepath.Separator))
	for i, part := range parts {
		at = filepath.Join(at, part)
		info, err := os.Lstat(at)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return no("where the agent cannot read the path")
		}
		if info.Mode()&fs.ModeSymlink != 0 {
			return no("through a link")
		}
		if i == len(parts)-1 {
			if links, known := hardLinks(info); !known || links != 1 {
				return no("to a file with more than one hard link")
			}
		}
	}
	return nil
}
