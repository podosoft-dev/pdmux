package jobs

import "golang.org/x/sys/unix"

// becomeReaper makes this process the parent of every descendant whose own parent ends.
func becomeReaper() { _ = unix.Prctl(unix.PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) }

// childless says that this process has no child, not even one that has ended. After
// becomeReaper that is: nothing it ever started still runs, however far it went away. The
// kernel answers it in one moment, where the process table is read piece by piece. sure
// is false where it cannot be asked.
func childless() (none, sure bool) {
	for {
		err := unix.Waitid(unix.P_ALL, 0, nil, unix.WEXITED|unix.WNOHANG|unix.WNOWAIT, nil)
		if err != unix.EINTR {
			return err == unix.ECHILD, err == nil || err == unix.ECHILD
		}
	}
}
