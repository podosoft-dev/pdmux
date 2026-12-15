package activity

import "golang.org/x/sys/unix"

// readBootID is the kernel's id of this boot, which it makes anew at every
// boot.
func readBootID() string {
	id, err := unix.Sysctl("kern.bootsessionuuid")
	if err != nil {
		return ""
	}
	return id
}

// readBootBegan is when this boot began, Unix milliseconds (kern.boottime).
func readBootBegan() (int64, bool) {
	began, err := unix.SysctlTimeval("kern.boottime")
	if err != nil || began.Sec <= 0 {
		return 0, false
	}
	return began.Sec*1000 + int64(began.Usec)/1000, true
}
