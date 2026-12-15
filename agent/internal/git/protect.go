package git

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/podosoft-dev/pdmux/agent/internal/fs"
	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// protectedRel lists the agent's own files and folders (config, state) that lie
// inside this checkout, as slash paths relative to it. The checkout and the
// protected paths are both resolved first, so a link into the checkout counts.
func protectedRel(repo string) []string {
	realRepo, err := filepath.EvalSymlinks(repo)
	if err != nil {
		return nil
	}
	out := []string{}
	for _, one := range fs.Paths() {
		real, err := filepath.EvalSymlinks(one)
		if err != nil {
			real = one
		}
		rel, err := filepath.Rel(realRepo, real)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			continue
		}
		out = append(out, filepath.ToSlash(rel))
	}
	return out
}

// excludeArgs turns protected paths into git pathspecs that leave them out of a
// diff or a patch. `icase` so a volume that ignores case cannot be asked around it.
func excludeArgs(repo string) []string {
	rels := protectedRel(repo)
	if len(rels) == 0 {
		return nil
	}
	args := []string{"--"}
	for _, rel := range rels {
		args = append(args, excludePathspec(rel))
	}
	return args
}

// blobProtected says whether `show <sha>:<path>` names something the agent keeps to
// itself (a protected path or anything below one).
func blobProtected(repo, spec string) bool {
	colon := strings.Index(spec, ":")
	if colon < 0 {
		return false
	}
	path := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(spec[colon+1:])), "./")
	for _, rel := range protectedRel(repo) {
		if strings.EqualFold(path, rel) || (len(path) > len(rel) && strings.EqualFold(path[:len(rel)], rel) && path[len(rel)] == '/') {
			return true
		}
	}
	return false
}

// untrackedRefused says whether an untracked file is one the agent keeps to itself,
// by opening it and asking the opened handle. An empty answer is "show it". It also
// returns a check to run after git has read the file: the name must still be the
// file that was asked about.
func untrackedRefused(repo, rel string) (refused bool, still func() bool) {
	root, err := os.OpenRoot(repo)
	if err != nil {
		return false, func() bool { return true }
	}
	defer root.Close()
	handle, err := root.Open(rel)
	if err != nil {
		// A link that leaves the checkout is shown by its target name only, never followed.
		return false, func() bool { return true }
	}
	defer handle.Close()
	if fs.Refused(handle) {
		return true, nil
	}
	first, err := handle.Stat()
	if err != nil {
		return true, nil
	}
	return false, func() bool {
		again, err := os.OpenRoot(repo)
		if err != nil {
			return false
		}
		defer again.Close()
		now, err := again.Open(rel)
		if err != nil {
			return false
		}
		defer now.Close()
		after, err := now.Stat()
		return err == nil && os.SameFile(first, after) && !fs.Refused(now)
	}
}

// workingFileRefused says whether the file now at `rel` in the checkout is one the agent
// keeps to itself, by opening it and asking the opened handle. A name that cannot be opened
// inside the checkout is not refused here (git shows a link by its target name only).
func workingFileRefused(repo, rel string) bool {
	root, err := os.OpenRoot(repo)
	if err != nil {
		return false
	}
	defer root.Close()
	handle, err := root.Open(rel)
	if err != nil {
		return false
	}
	defer handle.Close()
	return fs.Refused(handle)
}

// withoutOwnFiles drops the files whose working-tree file is one the agent keeps to itself:
// a tracked name that has become a hard link to the config would otherwise show its text.
func withoutOwnFiles(repo string, files []protocol.DiffFile) []protocol.DiffFile {
	if repo == "" {
		return files
	}
	kept := make([]protocol.DiffFile, 0, len(files))
	for _, file := range files {
		if workingFileRefused(repo, file.Path) {
			continue
		}
		kept = append(kept, file)
	}
	return kept
}

// blobFileRefused is workingFileRefused for the path a `show <sha>:<path>` names.
func blobFileRefused(repo, spec string) bool {
	colon := strings.Index(spec, ":")
	if colon < 0 {
		return false
	}
	return workingFileRefused(repo, filepath.FromSlash(strings.TrimPrefix(filepath.ToSlash(filepath.Clean(spec[colon+1:])), "./")))
}

// excludePathspec is the pathspec that leaves one protected path out of a diff: literal
// (no globbing) and case-insensitive, so a volume that ignores case cannot be asked around it.
func excludePathspec(rel string) string {
	return ":(exclude,icase,literal)" + rel
}
