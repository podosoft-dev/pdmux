package aicli

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"path"
	"strings"
)

// entriesMax is the most files and folders of one archive. The largest known has 473.
const entriesMax = 50_000

// unpack writes the archive below into, which has to be there and empty.
//
// ⚠ THE DIGEST SAYS THAT IT IS THE FILE THE VENDOR LISTS, NOT THAT IT IS HARMLESS. Refused as
// a whole: a name that is absolute or climbs, a link that leads out, a hard link, a device, a
// name that is there twice, and more than limit bytes. Everything is written through os.Root,
// which does not follow a link out of the folder either.
func unpack(ctx context.Context, archive, into string, limit int64) error {
	in, err := os.Open(archive)
	if err != nil {
		return fail(CodeFailed, "open: %w", err)
	}
	defer in.Close()
	packed, err := gzip.NewReader(in)
	if err != nil {
		return fail(CodeArchive, "gzip: %w", err)
	}
	defer packed.Close()
	root, err := os.OpenRoot(into)
	if err != nil {
		return fail(CodeFailed, "open the folder: %w", err)
	}
	defer root.Close()

	left := limit
	var links []string
	entries := tar.NewReader(packed)
	for count := 0; ; count++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		header, err := entries.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fail(CodeArchive, "read: %w", err)
		}
		if count >= entriesMax {
			return fail(CodeArchive, "more than %d entries", entriesMax)
		}
		if header.Typeflag == tar.TypeXGlobalHeader {
			continue
		}
		name := strings.TrimSuffix(header.Name, "/")
		if name == "." && header.Typeflag == tar.TypeDir {
			continue
		}
		name = strings.TrimPrefix(name, "./")
		if !entryAllowed(name) {
			return fail(CodeArchive, "a name that is not allowed")
		}
		if parent := path.Dir(name); parent != "." {
			if err := root.MkdirAll(parent, 0o755); err != nil {
				return refusedBy(err)
			}
		}
		switch header.Typeflag {
		case tar.TypeDir:
			if err := root.MkdirAll(name, 0o755); err != nil {
				return refusedBy(err)
			}
		case tar.TypeReg:
			if left -= header.Size; header.Size < 0 || left < 0 {
				return fail(CodeArchive, "more than %d bytes unpacked", limit)
			}
			// Of its mode only whether it is a program.
			mode := os.FileMode(0o644)
			if header.Mode&0o111 != 0 {
				mode = 0o755
			}
			if err := writeEntry(root, name, mode, entries); err != nil {
				return err
			}
		case tar.TypeSymlink:
			if err := root.Symlink(header.Linkname, name); err != nil {
				return refusedBy(err)
			}
			links = append(links, name)
		default:
			return fail(CodeArchive, "an entry of the kind %q", header.Typeflag)
		}
	}
	// ⚠ FOLLOWED WHEN ALL ARE THERE, not judged by its words: a link through another link can lead
	// out though neither says so. The root refuses every way out, and what is refused is removed.
	for _, name := range links {
		if _, err := root.Stat(name); err != nil {
			return fail(CodeArchive, "a link that leads nowhere in the folder")
		}
	}
	return nil
}

func writeEntry(root *os.Root, name string, mode os.FileMode, from io.Reader) error {
	out, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return refusedBy(err)
	}
	defer out.Close()
	if _, err := io.Copy(out, from); err != nil {
		var written *os.PathError
		if errors.As(err, &written) {
			return fail(CodeFailed, "write: %w", err)
		}
		return fail(CodeArchive, "read: %w", err)
	}
	return settleFile(out, mode)
}

// settleFile brings a file to the disk before its folder gets the name that says it is whole.
func settleFile(file *os.File, mode os.FileMode) error {
	if err := file.Chmod(mode); err != nil { // the umask had its say when it was made
		return fail(CodeFailed, "mode: %w", err)
	}
	if err := file.Sync(); err != nil {
		return fail(CodeFailed, "sync: %w", err)
	}
	if err := file.Close(); err != nil {
		return fail(CodeFailed, "close: %w", err)
	}
	return nil
}

// refusedBy is an error of making an entry: the archive's fault, unless the disk is full.
func refusedBy(err error) error { return fail(CodeArchive, "make an entry: %w", err) }
