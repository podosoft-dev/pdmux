package activity

import (
	"bufio"
	"os"
	"strconv"
	"strings"
)

// readBootID is the kernel's id of this boot, which it makes anew at every
// boot.
func readBootID() string {
	data, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// readBootBegan is when this boot began, Unix milliseconds: the kernel's
// btime, in whole seconds, rounded down.
func readBootBegan() (int64, bool) {
	file, err := os.Open("/proc/stat")
	if err != nil {
		return 0, false
	}
	defer file.Close()
	lines := bufio.NewScanner(file)
	for lines.Scan() {
		if rest, ok := strings.CutPrefix(lines.Text(), "btime "); ok {
			seconds, err := strconv.ParseInt(strings.TrimSpace(rest), 10, 64)
			if err != nil || seconds <= 0 {
				return 0, false
			}
			return seconds * 1000, true
		}
	}
	return 0, false
}
