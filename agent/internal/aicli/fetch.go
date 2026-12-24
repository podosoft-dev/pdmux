package aicli

import (
	"context"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"os"
	"strings"
	"syscall"
	"time"

	"github.com/podosoft-dev/pdmux/agent/internal/protocol"
)

// failure is an install that did not come to be, and what the answer says of it.
type failure struct {
	code string
	err  error
}

func (f *failure) Error() string { return f.code + ": " + f.err.Error() }
func (f *failure) Unwrap() error { return f.err }

func fail(code, format string, args ...any) error {
	return &failure{code: code, err: fmt.Errorf(format, args...)}
}

// codeOf is the code of an error; one of the disk is said as that wherever it came up.
func codeOf(err error) string {
	if errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT) {
		return CodeDisk
	}
	var known *failure
	if errors.As(err, &known) {
		return known.code
	}
	return CodeFailed
}

// newClient follows no redirect: the address was allowed, not where it leads. It takes the
// bytes as they are, for the digest is over those.
func newClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.DisableCompression = true
	transport.ResponseHeaderTimeout = time.Minute
	return &http.Client{Transport: transport}
}

// fetch writes a file to path and compares it with its digest on the way: it is on the disk
// and never whole in memory. What it leaves after an error is the caller's to remove.
//
// It is given up when nothing came for stall, and in any case after total: a source that sends
// a byte now and then would hold up every other install.
func fetch(ctx context.Context, client *http.Client, file protocol.AgentAiCliFile, path string, stall, total time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, total)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, file.URL, nil)
	if err != nil {
		return fail(CodeDownload, "request: %w", err)
	}
	still := *client
	still.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	response, err := still.Do(request)
	if err != nil {
		return fail(CodeDownload, "fetch: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fail(CodeDownload, "the source answered %d", response.StatusCode)
	}
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fail(CodeFailed, "open: %w", err)
	}
	defer out.Close()
	sum := digester(file.Digest)
	watch := time.AfterFunc(stall, cancel)
	defer watch.Stop()
	body := readerFunc(func(p []byte) (int, error) {
		n, err := response.Body.Read(p)
		watch.Reset(stall)
		return n, err
	})
	// ⚠ ONE BYTE MORE THAN THERE MAY BE, to tell a file that is too long, and no more: a source
	// that never ends fills no disk.
	got, err := io.Copy(io.MultiWriter(out, sum), io.LimitReader(body, file.Size+1))
	switch {
	case err != nil:
		return fail(CodeDownload, "after %d bytes: %w", got, err)
	case got > file.Size:
		return fail(CodeDigest, "the file is longer than %d bytes", file.Size)
	}
	if _, want, _ := strings.Cut(file.Digest, ":"); hex.EncodeToString(sum.Sum(nil)) != want {
		if got < file.Size {
			// Cut without a word, or a page that a proxy put in its place: the next try may get it.
			return fail(CodeDownload, "%d bytes of %d", got, file.Size)
		}
		return fail(CodeDigest, "the file is not the one that was checked")
	}
	if err := out.Close(); err != nil {
		return fail(CodeFailed, "close: %w", err)
	}
	return nil
}

func digester(digest string) hash.Hash {
	if strings.HasPrefix(digest, "sha512:") {
		return sha512.New()
	}
	return sha256.New()
}

type readerFunc func(p []byte) (int, error)

func (r readerFunc) Read(p []byte) (int, error) { return r(p) }
