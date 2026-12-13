package sys

import (
	"context"
	"strconv"
	"sync"
	"time"
)

// processDirTTL bounds how long a looked-up directory is reused.
const processDirTTL = 2 * time.Second

// processDirTimeoutMs bounds one lookup; the caller's own budget is shorter
// still, and whatever is not answered in time is simply not used.
const processDirTimeoutMs = 1000

var processDirCache = struct {
	sync.Mutex
	entries map[int]processDirEntry
}{entries: map[int]processDirEntry{}}

type processDirEntry struct {
	dir string
	at  time.Time
}

// ProcessDir is a running process's current directory, or "" when the platform
// will not say.
//
// macOS has no /proc. The kernel answers through `proc_pidinfo`, which Go can
// reach only through libSystem (cgo, or a raw-syscall trampoline whose calling
// convention differs between amd64 and arm64). This agent builds without cgo,
// so it asks `lsof`, which ships with every macOS and calls the same function:
// `lsof -a -p <pid> -d cwd -Fn`. That is a process start (tens of milliseconds),
// so an answer is reused for two seconds — a person hovering one line asks
// several times in a row, and a directory changes far less often than that.
func ProcessDir(ctx context.Context, pid int) string {
	if pid <= 0 {
		return ""
	}
	now := time.Now()
	processDirCache.Lock()
	if entry, ok := processDirCache.entries[pid]; ok && now.Sub(entry.at) < processDirTTL {
		processDirCache.Unlock()
		return entry.dir
	}
	processDirCache.Unlock()

	result := Run(ctx, ResolveBinary("lsof", "/usr/sbin/lsof"), []string{"-a", "-p", strconv.Itoa(pid), "-d", "cwd", "-Fn"}, Options{TimeoutMs: processDirTimeoutMs, MaxOutput: 8192})
	dir := ""
	if result.Code == 0 {
		dir = parseLsofCwd(result.Stdout)
	}
	processDirCache.Lock()
	for key, entry := range processDirCache.entries {
		if now.Sub(entry.at) >= processDirTTL {
			delete(processDirCache.entries, key)
		}
	}
	processDirCache.entries[pid] = processDirEntry{dir: dir, at: now}
	processDirCache.Unlock()
	return dir
}

// TerminalForeground is 0 on macOS: the session helper reports the foreground
// process group from the terminal it holds, and nothing else here can.
func TerminalForeground(int) int { return 0 }
