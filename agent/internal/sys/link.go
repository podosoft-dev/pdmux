package sys

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// linkHops bounds how many symbolic links ResolveLink follows, as the kernel's
// own limit does: a loop is an error, not a hang.
const linkHops = 40

// ResolveLink is the file a write to path should replace: path itself when it
// is not a symbolic link, else the file the chain of links ends at. A dangling
// link resolves to the path it names, so the write creates its target.
//
// WHY: a write through a sibling temporary and a rename replaces the NAME it
// renames onto. Renaming onto a link replaces the link with a regular file, and
// a person who keeps a CLI's settings in a dotfiles repository and links them
// into place silently loses the link. Renaming onto the target keeps both.
func ResolveLink(path string) (string, error) {
	current := path
	for range linkHops {
		info, err := os.Lstat(current)
		if errors.Is(err, os.ErrNotExist) {
			return current, nil
		}
		if err != nil {
			return "", err
		}
		if info.Mode()&os.ModeSymlink == 0 {
			return current, nil
		}
		target, err := os.Readlink(current)
		if err != nil {
			return "", err
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(current), target)
		}
		current = target
	}
	return "", fmt.Errorf("too many symbolic links from %s", path)
}
