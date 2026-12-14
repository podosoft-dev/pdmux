//go:build !windows

package activity

import (
	"os"
	"syscall"
)

// ownedBy is whether the file belongs to the user uid.
func ownedBy(info os.FileInfo, uid int) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && uid >= 0 && stat.Uid == uint32(uid)
}
