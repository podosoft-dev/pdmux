package agent

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

var distributionName = regexp.MustCompile(`^[a-z0-9._-]{1,64}$`)

// Read only ID. Never execute the file or expand shell expressions. The
// administrator's file replaces the vendor's file, even if it has no ID.
func distributionID(platform, root string) *string {
	if platform != "linux" {
		return nil
	}
	path := filepath.Join(root, "etc/os-release")
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		path = filepath.Join(root, "usr/lib/os-release")
		info, err = os.Stat(path)
	}
	const limit = 64 << 10
	if err != nil || !info.Mode().IsRegular() || info.Size() > limit {
		return nil
	}
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || len(data) > limit {
		return nil
	}
	var id *string
	for line := range strings.SplitSeq(string(data), "\n") {
		value, ok := strings.CutPrefix(strings.TrimSpace(line), "ID=")
		if !ok {
			continue
		}
		if len(value) >= 2 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
			value = value[1 : len(value)-1]
		}
		if !distributionName.MatchString(value) {
			return nil
		}
		id = &value
	}
	return id
}
